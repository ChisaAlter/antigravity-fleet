import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { bridge } from '../bridge';
import {
  DotMatrix3x3,
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCode,
  IconCopy,
  IconExpand,
  IconInfo,
  IconRefresh,
  IconSearch,
  IconSparkles,
} from './Icons';

// ============================================================================
// Unified Safe Host Actions & Bounded In-Memory State Cache
// ============================================================================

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

// ============================================================================
// Shared Helpers
// ============================================================================

function copyPlainText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text: string): boolean {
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

function sanitizeDownloadFilename(rawName: string, fallbackName: string): string {
  const base = rawName
    .split(/[\\/]/)
    .filter(Boolean)
    .pop()
    // eslint-disable-next-line no-control-regex
    ?.replace(/[\u0000-\u001F\u007F<>:"|?*]/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') return fallbackName;
  return base.slice(0, 120);
}

function triggerBrowserDownload(
  filename: string,
  content: string,
  mimeType = 'text/plain;charset=utf-8',
): void {
  if (typeof document === 'undefined') return;
  const safeName = sanitizeDownloadFilename(filename, 'export.txt');
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function asString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const cleaned = v.replace(/[,\s%]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asArray<T = Record<string, unknown>>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const SAFE_HTTP_URL_RE = /^https?:\/\/\S+$/i;

function isSafeHttpUrl(raw: string): boolean {
  if (!SAFE_HTTP_URL_RE.test(raw.trim())) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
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

function emitHostActionFallback(action: GenUiHostAction): void {
  switch (action.type) {
    case 'copy':
      void copyPlainText(action.text);
      break;
    case 'fill_prompt':
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('captain-insert-prompt', {
            detail: { text: action.text, focus: true },
          }),
        );
      }
      break;
    case 'open_file': {
      const target = action.path.trim();
      if (!target) break;
      const slashPath = target.replace(/\\/g, '/');
      const uri = /^file:\/\//i.test(slashPath)
        ? slashPath
        : slashPath.startsWith('/')
          ? `file://${slashPath}`
          : `file:///${slashPath}`;
      void bridge.openFileInHost(action.line ? `${uri}#L${action.line}` : uri);
      break;
    }
    default:
      break;
  }
}

type SemanticTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

function normalizeStatusTone(raw: unknown): SemanticTone {
  const s = asString(raw).trim().toLowerCase();
  if (!s) return 'neutral';
  if (
    /^(pass|passed|ok|okay|success|succeeded|done|completed|ready|healthy|normal|online|up|true|yes)$/.test(
      s,
    ) ||
    /通过|成功|完成|已完成|正常|健康|就绪|可用/.test(s)
  ) {
    return 'success';
  }
  if (
    /^(fail|failed|error|err|critical|fatal|down|offline|broken|rejected|false|no)$/.test(s) ||
    /失败|异常|报错|错误|故障|中断|超时/.test(s)
  ) {
    return 'danger';
  }
  if (
    /^(warn|warning|degraded|slow|pending|waiting|attention|partial|skip|skipped)$/.test(s) ||
    /警告|告警|待处理|待确认|等待|降级|跳过/.test(s)
  ) {
    return 'warning';
  }
  if (
    /^(running|active|in_progress|in-progress|working|info|building)$/.test(s) ||
    /进行中|运行中|执行中|处理中/.test(s)
  ) {
    return 'info';
  }
  return 'neutral';
}

function detectTableStatusBadge(val: unknown): { text: string; tone: SemanticTone } | null {
  const text = asString(val).trim();
  if (!text || text.length > 24) return null;
  const lower = text.toLowerCase();
  if (
    /^(pass|passed|ok|success|done|completed|ready|healthy|online|通过|成功|完成|已完成|正常|健康)$/.test(
      lower,
    )
  ) {
    return { text, tone: 'success' };
  }
  if (/^(fail|failed|error|critical|offline|失败|异常|报错|错误)$/.test(lower)) {
    return { text, tone: 'danger' };
  }
  if (/^(warn|warning|pending|waiting|degraded|警告|告警|待处理|等待|跳过|skipped)$/.test(lower)) {
    return { text, tone: 'warning' };
  }
  if (/^(running|active|in_progress|working|进行中|运行中)$/.test(lower)) {
    return { text, tone: 'info' };
  }
  return null;
}

const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label = '复制' }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      className={`genui-action-btn ${copied ? 'active' : ''}`}
      onClick={() => {
        void copyPlainText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timerRef.current !== null) window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => {
            setCopied(false);
            timerRef.current = null;
          }, 1500);
        });
      }}
      title="复制源码"
    >
      {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      <span>{copied ? '已复制' : label}</span>
    </button>
  );
};

// ============================================================================
// Structured Action Descriptor Normalization (for comparison / action-bar)
// ============================================================================

interface ParsedGenUiActionItem {
  label: string;
  variant: 'primary' | 'secondary' | 'danger';
  hostAction?: GenUiHostAction;
  externalUrl?: string;
}

function parseGenUiActionItem(
  raw: unknown,
  fallbackLabel = '执行操作',
): ParsedGenUiActionItem | null {
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (!clean) return null;
    return {
      label: clean.length > 26 ? `${clean.slice(0, 25)}…` : clean,
      variant: 'secondary',
      hostAction: { type: 'fill_prompt', text: clean, source: 'action-bar' },
    };
  }
  if (!isPlainObject(raw)) return null;

  const label = asString(raw.label ?? raw.title ?? raw.text_label ?? raw.name).trim() || fallbackLabel;
  const variantRaw = asString(raw.variant ?? raw.tone ?? raw.style).trim().toLowerCase();
  const variant: 'primary' | 'secondary' | 'danger' =
    variantRaw === 'primary' || raw.primary === true
      ? 'primary'
      : variantRaw === 'danger' || variantRaw === 'destructive'
        ? 'danger'
        : 'secondary';

  const kind = asString(raw.type ?? raw.kind ?? raw.action ?? raw.hostAction).trim().toLowerCase();
  const url = asString(raw.url ?? raw.href).trim();
  if ((kind === 'open_url' || kind === 'url' || (!kind && url)) && url) {
    if (!isSafeHttpUrl(url)) return null;
    return { label, variant, externalUrl: url };
  }

  const filePath = asString(raw.path ?? raw.file ?? raw.filePath).trim();
  if (kind === 'open_file' || (!kind && filePath)) {
    if (!filePath) return null;
    const lineNum = asNumber(raw.line);
    return {
      label,
      variant,
      hostAction: {
        type: 'open_file',
        path: filePath,
        ...(lineNum !== null && lineNum > 0 ? { line: Math.round(lineNum) } : {}),
      },
    };
  }

  const crewId = asString(raw.crewId ?? raw.jamId).trim();
  const crewCode = asString(raw.crewCode ?? raw.code).trim();
  if (kind === 'focus_crew' || (!kind && (crewId || crewCode))) {
    if (!crewId && !crewCode) return null;
    return {
      label,
      variant,
      hostAction: {
        type: 'focus_crew',
        ...(crewId ? { crewId } : {}),
        ...(crewCode ? { crewCode } : {}),
        ...(raw.openDiff !== undefined ? { openDiff: Boolean(raw.openDiff) } : {}),
      },
    };
  }

  const tabRaw = asString(raw.tab ?? raw.bridgeTab).trim().toLowerCase();
  if (
    (kind === 'open_bridge_tab' || kind === 'bridge_tab' || (!kind && tabRaw)) &&
    (tabRaw === 'overview' || tabRaw === 'tasks' || tabRaw === 'drive' || tabRaw === 'artifacts')
  ) {
    return {
      label,
      variant,
      hostAction: { type: 'open_bridge_tab', tab: tabRaw },
    };
  }

  if (kind === 'copy') {
    const copyVal = asString(raw.text ?? raw.value ?? raw.content).trim();
    if (!copyVal) return null;
    return {
      label,
      variant,
      hostAction: { type: 'copy', text: copyVal },
    };
  }

  const promptText = asString(raw.prompt ?? raw.text ?? raw.message ?? raw.command).trim();
  if (!promptText) return null;

  if (kind === 'send_prompt' || kind === 'propose_send' || kind === 'send') {
    return {
      label,
      variant,
      hostAction: {
        type: 'send_prompt',
        text: promptText,
        requireConfirm: raw.requireConfirm !== false,
        source: 'genui-card',
        ...(raw.context !== undefined ? { context: raw.context } : {}),
      },
    };
  }

  return {
    label,
    variant,
    hostAction: {
      type: 'fill_prompt',
      text: promptText,
      source: 'genui-card',
      ...(raw.context !== undefined ? { context: raw.context } : {}),
    },
  };
}

function triggerParsedAction(
  item: ParsedGenUiActionItem,
  onAction?: (action: GenUiHostAction) => void,
): void {
  if (item.externalUrl) {
    void bridge.openExternalLink(item.externalUrl);
    return;
  }
  if (!item.hostAction) return;
  if (onAction) {
    onAction(item.hostAction);
  } else {
    emitHostActionFallback(item.hostAction);
  }
}

// ============================================================================
// 1. Native Structured Generative UI Renderer (```ui / ```genui)
// ============================================================================

export interface GenerativeUiBlockProps {
  raw: string;
  isClosed: boolean;
  lang?: string;
  renderMarkdown?: (md: string) => React.ReactNode;
  onAction?: (action: GenUiHostAction) => void;
  stateScopeKey?: string;
}

function safeParseGenUiJson(
  raw: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { ok: false, error: '空内容' };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return { ok: true, data: { sections: parsed } };
    }
    if (isPlainObject(parsed)) {
      return { ok: true, data: parsed };
    }
    return { ok: false, error: '根节点必须为 JSON 对象或数组' };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'JSON 解析失败',
    };
  }
}

function inferSectionType(sec: Record<string, unknown>): string {
  const explicit = asString(sec.type || sec.kind || sec.component).trim().toLowerCase();
  if (explicit) return explicit;
  if (Array.isArray(sec.metrics) || Array.isArray(sec.kpis)) return 'metrics';
  if (Array.isArray(sec.columns) && Array.isArray(sec.rows)) return 'table';
  if (Array.isArray(sec.steps) || Array.isArray(sec.timeline)) return 'timeline';
  if (Array.isArray(sec.cards) || Array.isArray(sec.options) || Array.isArray(sec.plans)) {
    return 'comparison';
  }
  if (Array.isArray(sec.bars)) return 'bar-chart';
  if (Array.isArray(sec.checks) || Array.isArray(sec.checklist)) return 'status-list';
  if (Array.isArray(sec.tabs) || Array.isArray(sec.panes)) return 'tabs';
  if (isPlainObject(sec.kv) || isPlainObject(sec.fields) || Array.isArray(sec.pairs) || Array.isArray(sec.entries)) {
    return 'kv-grid';
  }
  if (Array.isArray(sec.actions) || Array.isArray(sec.buttons)) return 'action-bar';
  if (typeof sec.markdown === 'string') return 'markdown';
  if (typeof sec.message === 'string' || typeof sec.variant === 'string') return 'callout';
  return 'unknown';
}

// --- View 1: Metrics / KPI Grid ---
const GenUiMetrics: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
  const items = asArray(sec.items ?? sec.metrics ?? sec.kpis ?? sec.data).filter(isPlainObject);
  if (items.length === 0) return null;

  return (
    <div className="genui-metrics">
      {items.map((item, idx) => {
        const label = asString(item.label ?? item.name ?? item.title ?? `指标 ${idx + 1}`);
        const value = asString(item.value ?? item.metric ?? '—');
        const delta = asString(item.delta ?? item.change ?? item.diff);
        const hint = asString(item.hint ?? item.subtitle ?? item.note ?? item.description);
        const tone = normalizeStatusTone(item.status ?? item.tone);
        const deltaTone: SemanticTone =
          item.deltaTone !== undefined
            ? normalizeStatusTone(item.deltaTone)
            : delta.startsWith('+')
              ? 'success'
              : delta.startsWith('-')
                ? 'danger'
                : tone;

        return (
          <div key={`${label}-${idx}`} className={`genui-metric-card tone-${tone}`}>
            <div className="genui-metric-label">{label}</div>
            <div className="genui-metric-val-row">
              <span className="genui-metric-value">{value}</span>
              {delta && <span className={`genui-pill tone-${deltaTone}`}>{delta}</span>}
            </div>
            {hint && <div className="genui-metric-hint">{hint}</div>}
          </div>
        );
      })}
    </div>
  );
};

// --- View 2: Searchable, Sortable & Exportable Table ---
interface TableColDef {
  key: string;
  label: string;
  align?: 'left' | 'center' | 'right';
}

function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

function escapeMarkdownTableCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

const GenUiTable: React.FC<{
  sec: Record<string, unknown>;
  scopeKey?: string;
}> = ({ sec, scopeKey }) => {
  const tableStateKey = scopeKey ? `${scopeKey}:table` : undefined;
  const cachedInit = getGenUiCachedState<{
    query: string;
    sortState: { colIdx: number; dir: 'asc' | 'desc' } | null;
  }>(tableStateKey, { query: '', sortState: null });

  const [query, setQuery] = useState<string>(() => cachedInit.query);
  const [sortState, setSortState] = useState<{ colIdx: number; dir: 'asc' | 'desc' } | null>(
    () => cachedInit.sortState,
  );
  const [copiedMd, setCopiedMd] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setGenUiCachedState(tableStateKey, { query, sortState });
  }, [tableStateKey, query, sortState]);

  const rawRows = asArray<unknown>(sec.rows ?? sec.data);
  const columns: TableColDef[] = useMemo(() => {
    const rawCols = asArray<unknown>(sec.columns ?? sec.headers);
    if (rawCols.length > 0) {
      return rawCols.map((c, idx) => {
        if (typeof c === 'string') return { key: c, label: c };
        if (isPlainObject(c)) {
          const key = asString(c.key ?? c.field ?? c.id ?? c.label ?? c.title ?? `col_${idx}`);
          const label = asString(c.label ?? c.title ?? c.name ?? key);
          const alignRaw = asString(c.align).toLowerCase();
          const align =
            alignRaw === 'right' || alignRaw === 'center' ? alignRaw : 'left';
          return { key, label, align };
        }
        return { key: `col_${idx}`, label: asString(c) };
      });
    }
    const firstObj = rawRows.find(isPlainObject);
    if (firstObj) {
      return Object.keys(firstObj).map((k) => ({ key: k, label: k }));
    }
    const firstArr = rawRows.find(Array.isArray);
    if (firstArr) {
      return firstArr.map((_, idx) => ({ key: String(idx), label: `列 ${idx + 1}` }));
    }
    return [];
  }, [sec.columns, sec.headers, rawRows]);

  const normalizedRows: unknown[][] = useMemo(() => {
    return rawRows.map((row) => {
      if (Array.isArray(row)) {
        return columns.map((_, idx) => row[idx] ?? '');
      }
      if (isPlainObject(row)) {
        return columns.map((col) => row[col.key] ?? row[col.label] ?? '');
      }
      return [row];
    });
  }, [rawRows, columns]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q
      ? normalizedRows.filter((cells) =>
          cells.some((cell) => asString(cell).toLowerCase().includes(q)),
        )
      : normalizedRows;

    if (!sortState) return base;
    const { colIdx, dir } = sortState;
    const mult = dir === 'asc' ? 1 : -1;
    return [...base].sort((a, b) => {
      const av = a[colIdx];
      const bv = b[colIdx];
      const an = asNumber(av);
      const bn = asNumber(bv);
      if (an !== null && bn !== null) {
        return (an - bn) * mult;
      }
      return asString(av).localeCompare(asString(bv), 'zh-CN', { numeric: true }) * mult;
    });
  }, [normalizedRows, query, sortState]);

  const toggleSort = (colIdx: number) => {
    setSortState((prev) => {
      if (!prev || prev.colIdx !== colIdx) return { colIdx, dir: 'asc' };
      if (prev.dir === 'asc') return { colIdx, dir: 'desc' };
      return null;
    });
  };

  const handleExportCsv = () => {
    const headerRow = columns.map((c) => escapeCsvCell(c.label)).join(',');
    const bodyRows = filteredRows.map((cells) =>
      columns.map((_, idx) => escapeCsvCell(asString(cells[idx] ?? ''))).join(','),
    );
    const csvContent = `\uFEFF${[headerRow, ...bodyRows].join('\r\n')}`;
    const rawTitle = asString(sec.title).trim();
    triggerBrowserDownload(
      rawTitle ? `${rawTitle}.csv` : 'table-export.csv',
      csvContent,
      'text/csv;charset=utf-8',
    );
  };

  const handleCopyMarkdown = () => {
    const header = `| ${columns.map((c) => escapeMarkdownTableCell(c.label)).join(' | ')} |`;
    const divider = `| ${columns
      .map((c) => (c.align === 'right' ? '---:' : c.align === 'center' ? ':---:' : '---'))
      .join(' | ')} |`;
    const rows = filteredRows.map(
      (cells) =>
        `| ${columns.map((_, idx) => escapeMarkdownTableCell(asString(cells[idx] ?? ''))).join(' | ')} |`,
    );
    const md = [header, divider, ...rows].join('\n');
    void copyPlainText(md).then((ok) => {
      if (!ok) return;
      setCopiedMd(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedMd(false);
        copyTimerRef.current = null;
      }, 1500);
    });
  };

  if (columns.length === 0) return null;

  return (
    <div className="genui-table-wrap">
      <div className="genui-table-toolbar">
        <div className="genui-search-box">
          <IconSearch size={12.5} />
          <input
            type="text"
            className="genui-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="关键字筛选表格…"
          />
          {query && (
            <button
              type="button"
              className="genui-clear-btn"
              onClick={() => setQuery('')}
              title="清空筛选"
            >
              ×
            </button>
          )}
        </div>
        <div className="genui-table-actions">
          <span className="genui-table-count">
            {filteredRows.length === normalizedRows.length
              ? `${normalizedRows.length} 行`
              : `${filteredRows.length} / ${normalizedRows.length} 行`}
          </span>
          <button
            type="button"
            className={`genui-action-btn ${copiedMd ? 'active' : ''}`}
            onClick={handleCopyMarkdown}
            title="复制当前表格为 Markdown"
          >
            {copiedMd ? <IconCheck size={11.5} /> : <IconCopy size={11.5} />}
            <span>{copiedMd ? '已复制 MD' : '复制 MD'}</span>
          </button>
          <button
            type="button"
            className="genui-action-btn"
            onClick={handleExportCsv}
            title="导出当前筛选结果为 CSV"
          >
            <span>导出 CSV</span>
          </button>
        </div>
      </div>

      <div className="genui-table-scroll">
        <table className="genui-table">
          <thead>
            <tr>
              {columns.map((col, idx) => {
                const active = sortState?.colIdx === idx;
                const arrow = active ? (sortState.dir === 'asc' ? '↑' : '↓') : '↕';
                return (
                  <th
                    key={`${col.key}-${idx}`}
                    style={{ textAlign: col.align ?? 'left' }}
                    className={`sortable ${active ? 'sorted' : ''}`}
                    onClick={() => toggleSort(idx)}
                    title="点击切换排序"
                  >
                    <span className="genui-th-inner">
                      <span>{col.label}</span>
                      <span className="genui-sort-arrow">{arrow}</span>
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {filteredRows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="genui-table-empty">
                  无匹配数据
                </td>
              </tr>
            ) : (
              filteredRows.map((cells, ri) => (
                <tr key={ri}>
                  {columns.map((col, ci) => {
                    const cellVal = cells[ci];
                    const badge = detectTableStatusBadge(cellVal);
                    return (
                      <td key={ci} style={{ textAlign: col.align ?? 'left' }}>
                        {badge ? (
                          <span className={`genui-pill tone-${badge.tone}`}>{badge.text}</span>
                        ) : (
                          asString(cellVal) || '—'
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

// --- View 3: Timeline / Steps ---
const GenUiTimeline: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
  const items = asArray(sec.items ?? sec.steps ?? sec.events ?? sec.timeline).filter(isPlainObject);
  if (items.length === 0) return null;

  return (
    <div className="genui-timeline">
      {items.map((item, idx) => {
        const title = asString(item.title ?? item.label ?? item.name ?? `阶段 ${idx + 1}`);
        const time = asString(item.time ?? item.timestamp ?? item.date ?? item.duration);
        const desc = asString(item.description ?? item.desc ?? item.detail ?? item.summary);
        const tone = normalizeStatusTone(item.status ?? item.state);

        return (
          <div key={`${title}-${idx}`} className={`genui-timeline-item tone-${tone}`}>
            <div className="genui-timeline-rail">
              <span className={`genui-timeline-dot tone-${tone}`} />
              {idx < items.length - 1 && <span className="genui-timeline-line" />}
            </div>
            <div className="genui-timeline-body">
              <div className="genui-timeline-head">
                <span className="genui-timeline-title">{title}</span>
                {time && <span className="genui-timeline-time">{time}</span>}
              </div>
              {desc && <div className="genui-timeline-desc">{desc}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
};

// --- View 4: Comparison / Cards (with Clickable Host Actions) ---
const GenUiComparison: React.FC<{
  sec: Record<string, unknown>;
  onAction?: (action: GenUiHostAction) => void;
}> = ({ sec, onAction }) => {
  const items = asArray(
    sec.items ?? sec.cards ?? sec.options ?? sec.plans ?? sec.candidates,
  ).filter(isPlainObject);
  if (items.length === 0) return null;

  return (
    <div className="genui-comparison">
      {items.map((item, idx) => {
        const title = asString(item.title ?? item.name ?? item.label ?? `方案 ${idx + 1}`);
        const subtitle = asString(item.subtitle ?? item.price ?? item.tagline);
        const recommended = Boolean(item.recommended ?? item.highlight ?? item.featured);
        const badge = asString(item.badge) || (recommended ? '推荐' : '');
        const summary = asString(item.summary ?? item.description ?? item.desc);
        const pros = asArray<unknown>(item.pros).map(asString).filter(Boolean);
        const cons = asArray<unknown>(item.cons).map(asString).filter(Boolean);
        const tags = asArray<unknown>(item.tags).map(asString).filter(Boolean);
        const specs = isPlainObject(item.specs)
          ? Object.entries(item.specs)
          : isPlainObject(item.metrics)
            ? Object.entries(item.metrics)
            : [];

        const rawActions = [
          ...asArray<unknown>(item.actions),
          ...(item.action ? [item.action] : []),
          ...(item.cta ? [item.cta] : []),
        ];
        let parsedActions = rawActions
          .map((a) => parseGenUiActionItem(a, `选择 ${title}`))
          .filter((a): a is ParsedGenUiActionItem => Boolean(a));

        if (parsedActions.length === 0 && sec.hideActions !== true) {
          const defaultPrompt =
            asString(item.prompt).trim() || `采用「${title}」，请按此方案继续推进。`;
          parsedActions = [
            {
              label: recommended ? '采纳推荐方案' : '选择此方案',
              variant: recommended ? 'primary' : 'secondary',
              hostAction: {
                type: 'fill_prompt',
                text: defaultPrompt,
                source: 'comparison-card',
                context: { title, idx },
              },
            },
          ];
        }

        return (
          <div
            key={`${title}-${idx}`}
            className={`genui-compare-card ${recommended ? 'recommended' : ''}`}
          >
            <div className="genui-compare-head">
              <div className="genui-compare-title-wrap">
                <span className="genui-compare-title">{title}</span>
                {subtitle && <span className="genui-compare-sub">{subtitle}</span>}
              </div>
              {badge && (
                <span className={`genui-pill ${recommended ? 'tone-info' : 'tone-neutral'}`}>
                  {badge}
                </span>
              )}
            </div>

            {summary && <div className="genui-compare-summary">{summary}</div>}

            {specs.length > 0 && (
              <div className="genui-compare-specs">
                {specs.map(([k, v]) => (
                  <div key={k} className="genui-compare-spec-row">
                    <span className="genui-compare-spec-k">{k}</span>
                    <span className="genui-compare-spec-v">{asString(v)}</span>
                  </div>
                ))}
              </div>
            )}

            {pros.length > 0 && (
              <ul className="genui-compare-list pros">
                {pros.map((p, pi) => (
                  <li key={pi}>+ {p}</li>
                ))}
              </ul>
            )}

            {cons.length > 0 && (
              <ul className="genui-compare-list cons">
                {cons.map((c, ci) => (
                  <li key={ci}>- {c}</li>
                ))}
              </ul>
            )}

            {tags.length > 0 && (
              <div className="genui-compare-tags">
                {tags.map((t, ti) => (
                  <span key={ti} className="genui-tag">
                    {t}
                  </span>
                ))}
              </div>
            )}

            {parsedActions.length > 0 && (
              <div className="genui-compare-actions">
                {parsedActions.map((act, ai) => (
                  <button
                    key={`${act.label}-${ai}`}
                    type="button"
                    className={`genui-card-cta-btn is-${act.variant}`}
                    onClick={() => triggerParsedAction(act, onAction)}
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

// --- View 5: Horizontal Bar Chart / Progress ---
const GenUiBars: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
  const items = useMemo(
    () => asArray(sec.items ?? sec.bars ?? sec.data).filter(isPlainObject),
    [sec.items, sec.bars, sec.data],
  );
  const explicitMax = asNumber(sec.max);
  const computedMax = useMemo(() => {
    if (explicitMax !== null && explicitMax > 0) return explicitMax;
    let maxVal = 0;
    for (const item of items) {
      const m = asNumber(item.max);
      const v = asNumber(item.value) ?? 0;
      if (m !== null && m > maxVal) maxVal = m;
      if (v > maxVal) maxVal = v;
    }
    return maxVal > 0 ? maxVal : 100;
  }, [explicitMax, items]);

  if (items.length === 0) return null;

  return (
    <div className="genui-bars">
      {items.map((item, idx) => {
        const label = asString(item.label ?? item.name ?? item.title ?? `项 ${idx + 1}`);
        const numVal = asNumber(item.value) ?? 0;
        const unit = asString(item.unit);
        const itemMax = asNumber(item.max) ?? (unit === '%' && numVal <= 100 ? 100 : computedMax);
        const pct = itemMax > 0 ? Math.max(0, Math.min(100, (numVal / itemMax) * 100)) : 0;
        const color = asString(item.color);
        const hint = asString(item.hint ?? item.note);

        let barBg: string | undefined;
        if (color === 'success') barBg = 'var(--success)';
        else if (color === 'warning') barBg = 'var(--warning)';
        else if (color === 'danger' || color === 'error') barBg = 'var(--danger)';
        else if (color === 'primary') barBg = 'var(--primary)';
        else if (color && /^#[0-9a-fA-F]{3,8}$|^(?:rgb|hsl)a?\(/.test(color)) barBg = color;

        return (
          <div key={`${label}-${idx}`} className="genui-bar-row">
            <div className="genui-bar-head">
              <span className="genui-bar-label" title={hint || label}>
                {label}
              </span>
              <span className="genui-bar-value">
                {numVal}
                {unit}
              </span>
            </div>
            <div className="genui-bar-track">
              <div
                className="genui-bar-fill"
                style={{
                  width: `${pct}%`,
                  ...(barBg ? { background: barBg } : {}),
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};

// --- View 6: Status List / Checklist ---
const GenUiStatusList: React.FC<{
  sec: Record<string, unknown>;
  scopeKey?: string;
}> = ({ sec, scopeKey }) => {
  const statusStateKey = scopeKey ? `${scopeKey}:status` : undefined;
  const cachedInit = getGenUiCachedState<{
    filterMode: 'all' | 'abnormal';
    expanded: Record<number, boolean>;
  }>(statusStateKey, { filterMode: 'all', expanded: {} });

  const items = asArray(sec.items ?? sec.checks ?? sec.checklist ?? sec.list).filter(isPlainObject);
  const [filterMode, setFilterMode] = useState<'all' | 'abnormal'>(() => cachedInit.filterMode);
  const [expanded, setExpanded] = useState<Record<number, boolean>>(() => cachedInit.expanded);

  useEffect(() => {
    setGenUiCachedState(statusStateKey, { filterMode, expanded });
  }, [statusStateKey, filterMode, expanded]);

  if (items.length === 0) return null;

  const enriched = items.map((item, idx) => {
    const label = asString(item.label ?? item.title ?? item.name ?? `检查项 ${idx + 1}`);
    const statusRaw = asString(item.status ?? item.state ?? 'ok');
    const tone = normalizeStatusTone(statusRaw);
    const detail = asString(item.detail ?? item.description ?? item.message ?? item.note);
    const category = asString(item.category ?? item.group);
    const isAbnormal = tone === 'danger' || tone === 'warning';
    return { idx, label, statusRaw, tone, detail, category, isAbnormal };
  });

  const abnormalCount = enriched.filter((e) => e.isAbnormal).length;
  const visible =
    filterMode === 'abnormal' ? enriched.filter((e) => e.isAbnormal) : enriched;

  return (
    <div className="genui-status-list">
      <div className="genui-status-filters">
        <button
          type="button"
          className={`genui-filter-pill ${filterMode === 'all' ? 'active' : ''}`}
          onClick={() => setFilterMode('all')}
        >
          全部 ({enriched.length})
        </button>
        <button
          type="button"
          className={`genui-filter-pill ${filterMode === 'abnormal' ? 'active' : ''}`}
          onClick={() => setFilterMode('abnormal')}
        >
          异常/关注 ({abnormalCount})
        </button>
      </div>

      {visible.length === 0 ? (
        <div className="genui-status-empty">当前筛选下暂无异常项</div>
      ) : (
        <div className="genui-status-items">
          {visible.map((entry) => {
            const hasDetail = Boolean(entry.detail);
            const isOpen = Boolean(expanded[entry.idx]);
            return (
              <div key={entry.idx} className={`genui-status-item tone-${entry.tone}`}>
                <div
                  className={`genui-status-row ${hasDetail ? 'clickable' : ''}`}
                  onClick={() => {
                    if (hasDetail) {
                      setExpanded((prev) => ({ ...prev, [entry.idx]: !prev[entry.idx] }));
                    }
                  }}
                >
                  <span className={`genui-status-dot tone-${entry.tone}`} />
                  <span className="genui-status-label">{entry.label}</span>
                  {entry.category && <span className="genui-tag">{entry.category}</span>}
                  <span className={`genui-pill tone-${entry.tone}`}>
                    {entry.statusRaw || 'ok'}
                  </span>
                  {hasDetail && (
                    <span className="genui-status-chev">
                      {isOpen ? <IconChevDown size={12} /> : <IconChevRight size={12} />}
                    </span>
                  )}
                </div>
                {hasDetail && isOpen && (
                  <div className="genui-status-detail">{entry.detail}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

// --- View 8: Callout ---
const GenUiCallout: React.FC<{
  sec: Record<string, unknown>;
  renderMarkdown?: (md: string) => React.ReactNode;
}> = ({ sec, renderMarkdown }) => {
  const variantRaw = asString(
    sec.variant ?? sec.tone ?? sec.level ?? sec.status ?? 'note',
  ).toLowerCase();
  const variant =
    variantRaw === 'tip' || variantRaw === 'success'
      ? 'tip'
      : variantRaw === 'important'
        ? 'important'
        : variantRaw === 'warning' || variantRaw === 'warn'
          ? 'warning'
          : variantRaw === 'caution' || variantRaw === 'danger' || variantRaw === 'error'
            ? 'caution'
            : 'note';
  const title = asString(sec.title);
  const body = asString(sec.text ?? sec.content ?? sec.message ?? sec.body ?? sec.description);

  return (
    <div className={`genui-callout variant-${variant}`}>
      <div className="genui-callout-icon">
        {variant === 'warning' || variant === 'caution' ? (
          <IconAlertTriangle size={14} />
        ) : variant === 'tip' ? (
          <IconSparkles size={14} />
        ) : (
          <IconInfo size={14} />
        )}
      </div>
      <div className="genui-callout-body">
        {title && <div className="genui-callout-title">{title}</div>}
        {body && (
          <div className="genui-callout-text">
            {renderMarkdown ? renderMarkdown(body) : body}
          </div>
        )}
      </div>
    </div>
  );
};

// --- View 9: Key-Value Properties Grid (kv-grid) ---
const GenUiKvGrid: React.FC<{
  sec: Record<string, unknown>;
  onAction?: (action: GenUiHostAction) => void;
}> = ({ sec, onAction }) => {
  const entries = useMemo(() => {
    const rawList = asArray(sec.items ?? sec.pairs ?? sec.entries);
    if (rawList.length > 0) {
      return rawList
        .filter(isPlainObject)
        .map((item, idx) => ({
          key: asString(item.key ?? item.label ?? item.name ?? `属性 ${idx + 1}`),
          value: asString(item.value ?? item.val ?? item.text ?? '—'),
          path: asString(item.path).trim(),
          mono: Boolean(item.mono ?? item.code),
        }));
    }
    const obj = isPlainObject(sec.fields)
      ? sec.fields
      : isPlainObject(sec.kv)
        ? sec.kv
        : isPlainObject(sec.data)
          ? sec.data
          : null;
    if (!obj) return [];
    return Object.entries(obj).map(([k, v]) => ({
      key: k,
      value: asString(v) || '—',
      path: '',
      mono: false,
    }));
  }, [sec]);

  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (entries.length === 0) return null;

  return (
    <div className="genui-kv-grid">
      {entries.map((entry, idx) => {
        const badge = detectTableStatusBadge(entry.value);
        return (
          <div key={`${entry.key}-${idx}`} className="genui-kv-item">
            <span className="genui-kv-key">{entry.key}</span>
            <div className="genui-kv-val-row">
              {entry.path ? (
                <button
                  type="button"
                  className="md-file-link"
                  onClick={() => {
                    const act: GenUiHostAction = { type: 'open_file', path: entry.path };
                    if (onAction) onAction(act);
                    else emitHostActionFallback(act);
                  }}
                >
                  {entry.value || entry.path}
                </button>
              ) : badge ? (
                <span className={`genui-pill tone-${badge.tone}`}>{badge.text}</span>
              ) : (
                <span className={`genui-kv-val ${entry.mono ? 'is-mono' : ''}`}>
                  {entry.value}
                </span>
              )}
              {entry.value && entry.value !== '—' && (
                <button
                  type="button"
                  className="genui-kv-copy-btn"
                  title="复制值"
                  onClick={() => {
                    void copyPlainText(entry.value).then((ok) => {
                      if (!ok) return;
                      setCopiedIdx(idx);
                      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
                      timerRef.current = window.setTimeout(() => {
                        setCopiedIdx(null);
                        timerRef.current = null;
                      }, 1200);
                    });
                  }}
                >
                  {copiedIdx === idx ? <IconCheck size={11} /> : <IconCopy size={11} />}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

// --- View 10: Action Bar ---
const GenUiActionBar: React.FC<{
  sec: Record<string, unknown>;
  onAction?: (action: GenUiHostAction) => void;
}> = ({ sec, onAction }) => {
  const rawActions = asArray<unknown>(sec.actions ?? sec.buttons ?? sec.items);
  const actions = rawActions
    .map((a) => parseGenUiActionItem(a))
    .filter((a): a is ParsedGenUiActionItem => Boolean(a));
  if (actions.length === 0) return null;

  return (
    <div className="genui-action-bar">
      {actions.map((act, idx) => (
        <button
          key={`${act.label}-${idx}`}
          type="button"
          className={`genui-card-cta-btn is-${act.variant}`}
          onClick={() => triggerParsedAction(act, onAction)}
        >
          {act.label}
        </button>
      ))}
    </div>
  );
};

// --- View 7: Tabs ---
const GenUiTabs: React.FC<{
  sec: Record<string, unknown>;
  renderMarkdown?: (md: string) => React.ReactNode;
  onAction?: (action: GenUiHostAction) => void;
  scopeKey?: string;
}> = ({ sec, renderMarkdown, onAction, scopeKey }) => {
  const tabsStateKey = scopeKey ? `${scopeKey}:tabs` : undefined;
  const tabs = asArray(sec.tabs ?? sec.items ?? sec.panes).filter(isPlainObject);
  const [activeIdx, setActiveIdx] = useState<number>(() =>
    getGenUiCachedState<number>(tabsStateKey, 0),
  );

  useEffect(() => {
    setGenUiCachedState(tabsStateKey, activeIdx);
  }, [tabsStateKey, activeIdx]);

  if (tabs.length === 0) return null;
  const safeIdx = Math.min(activeIdx, tabs.length - 1);
  const current = tabs[safeIdx];
  const nestedSections = asArray(current.sections).filter(isPlainObject);
  const nestedSection = isPlainObject(current.section) ? current.section : null;
  const mdText = asString(current.markdown ?? current.content ?? current.text ?? current.body);

  return (
    <div className="genui-tabs">
      <div className="genui-tabs-bar" role="tablist">
        {tabs.map((t, idx) => {
          const label = asString(t.label ?? t.title ?? t.name ?? `标签 ${idx + 1}`);
          const active = idx === safeIdx;
          return (
            <button
              key={`${label}-${idx}`}
              type="button"
              role="tab"
              aria-selected={active}
              className={`genui-tab-btn ${active ? 'active' : ''}`}
              onClick={() => setActiveIdx(idx)}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div className="genui-tabs-panel">
        {nestedSections.length > 0 &&
          nestedSections.map((child, ci) => (
            <GenUiSection
              key={ci}
              sec={child}
              renderMarkdown={renderMarkdown}
              onAction={onAction}
              scopeKey={scopeKey ? `${scopeKey}:tab${safeIdx}:${ci}` : undefined}
            />
          ))}
        {nestedSection && (
          <GenUiSection
            sec={nestedSection}
            renderMarkdown={renderMarkdown}
            onAction={onAction}
            scopeKey={scopeKey ? `${scopeKey}:tab${safeIdx}:single` : undefined}
          />
        )}
        {mdText && (
          <div className="genui-tab-markdown">
            {renderMarkdown ? renderMarkdown(mdText) : <p>{mdText}</p>}
          </div>
        )}
      </div>
    </div>
  );
};

const GenUiSection: React.FC<{
  sec: Record<string, unknown>;
  renderMarkdown?: (md: string) => React.ReactNode;
  onAction?: (action: GenUiHostAction) => void;
  scopeKey?: string;
  hideHeading?: boolean;
}> = ({ sec, renderMarkdown, onAction, scopeKey, hideHeading = false }) => {
  const type = inferSectionType(sec);
  const title = !hideHeading ? asString(sec.title) : '';
  const subtitle = !hideHeading ? asString(sec.subtitle) : '';

  const renderBody = () => {
    switch (type) {
      case 'metrics':
      case 'kpi':
        return <GenUiMetrics sec={sec} />;
      case 'table':
        return <GenUiTable sec={sec} scopeKey={scopeKey} />;
      case 'timeline':
      case 'steps':
        return <GenUiTimeline sec={sec} />;
      case 'comparison':
      case 'cards':
        return <GenUiComparison sec={sec} onAction={onAction} />;
      case 'bar-chart':
      case 'bar_chart':
      case 'bars':
      case 'progress':
        return <GenUiBars sec={sec} />;
      case 'status-list':
      case 'status_list':
      case 'checklist':
        return <GenUiStatusList sec={sec} scopeKey={scopeKey} />;
      case 'tabs':
        return (
          <GenUiTabs
            sec={sec}
            renderMarkdown={renderMarkdown}
            onAction={onAction}
            scopeKey={scopeKey}
          />
        );
      case 'callout':
        return <GenUiCallout sec={sec} renderMarkdown={renderMarkdown} />;
      case 'kv-grid':
      case 'kv_grid':
      case 'kv':
      case 'properties':
      case 'metadata':
        return <GenUiKvGrid sec={sec} onAction={onAction} />;
      case 'action-bar':
      case 'action_bar':
      case 'actions':
        return <GenUiActionBar sec={sec} onAction={onAction} />;
      case 'markdown':
      case 'text': {
        const md = asString(sec.markdown ?? sec.content ?? sec.text);
        return md ? (
          <div className="genui-text-section">
            {renderMarkdown ? renderMarkdown(md) : <p>{md}</p>}
          </div>
        ) : null;
      }
      default:
        return (
          <pre className="genui-raw-pre">
            <code>{JSON.stringify(sec, null, 2)}</code>
          </pre>
        );
    }
  };

  // Callout already renders its own title inside its layout
  const showHeader = type !== 'callout' && Boolean(title || subtitle);

  return (
    <div className="genui-section">
      {showHeader && (
        <div className="genui-section-head">
          {title && <div className="genui-section-title">{title}</div>}
          {subtitle && <div className="genui-section-sub">{subtitle}</div>}
        </div>
      )}
      {renderBody()}
    </div>
  );
};

export const GenerativeUiBlock: React.FC<GenerativeUiBlockProps> = ({
  raw,
  isClosed,
  lang = 'ui',
  renderMarkdown,
  onAction,
  stateScopeKey,
}) => {
  const [showSource, setShowSource] = useState(false);
  const [fallbackExpanded, setFallbackExpanded] = useState(false);

  if (!isClosed) {
    return (
      <div className="genui-root">
        <div className="genui-card genui-skeleton">
          <div className="genui-skeleton-head">
            <DotMatrix3x3 small />
            <span>正在构建交互式可视化视图…</span>
          </div>
          <div className="genui-skeleton-bars">
            <span className="genui-skeleton-bar" style={{ width: '78%' }} />
            <span className="genui-skeleton-bar" style={{ width: '54%' }} />
          </div>
        </div>
      </div>
    );
  }

  const parsed = safeParseGenUiJson(raw);

  if (!parsed.ok) {
    return (
      <div className="genui-root">
        <div className="genui-card genui-fallback-card">
          <div className="genui-card-toolbar">
            <div className="genui-card-title-group">
              <IconAlertCircle size={13} />
              <span className="genui-card-title">视图数据未闭合或解析降级</span>
              <span className="genui-card-sub">{parsed.error}</span>
            </div>
            <div className="genui-card-actions">
              <CopyButton text={raw} />
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => setFallbackExpanded((v) => !v)}
              >
                {fallbackExpanded ? '收起原文' : '查看原文'}
              </button>
            </div>
          </div>
          {fallbackExpanded && (
            <pre className="genui-raw-pre">
              <code>{raw}</code>
            </pre>
          )}
        </div>
      </div>
    );
  }

  const data = parsed.data;
  const sections = Array.isArray(data.sections)
    ? data.sections.filter(isPlainObject)
    : [data];
  const topActions =
    Array.isArray(data.sections) && Array.isArray(data.actions) ? data.actions : null;
  const topTitle = asString(data.title);
  const topSubtitle = asString(data.subtitle);
  const isSingleSection = !Array.isArray(data.sections);
  const singleType = isSingleSection ? inferSectionType(data) : 'container';
  const prettyJson = JSON.stringify(data, null, 2);

  return (
    <div className="genui-root" data-genui-lang={lang}>
      <div className="genui-card">
        <div className="genui-card-toolbar">
          <div className="genui-card-title-group">
            <span className="genui-card-badge">
              <IconSparkles size={11} />
              <span>视图</span>
            </span>
            {topTitle && singleType !== 'callout' && (
              <span className="genui-card-title">{topTitle}</span>
            )}
            {topSubtitle && singleType !== 'callout' && (
              <span className="genui-card-sub">{topSubtitle}</span>
            )}
          </div>
          <div className="genui-card-actions">
            {showSource && <CopyButton text={prettyJson} />}
            <button
              type="button"
              className={`genui-action-btn ${showSource ? 'active' : ''}`}
              onClick={() => setShowSource((v) => !v)}
              title={showSource ? '切换回交互视图' : '查看/复制 JSON 源码'}
            >
              <IconCode size={12} />
              <span>{showSource ? '视图' : '查看源码'}</span>
            </button>
          </div>
        </div>

        {showSource ? (
          <pre className="genui-raw-pre">
            <code>{prettyJson}</code>
          </pre>
        ) : (
          <div className="genui-sections">
            {sections.map((sec, idx) => (
              <GenUiSection
                key={idx}
                sec={sec}
                renderMarkdown={renderMarkdown}
                onAction={onAction}
                scopeKey={stateScopeKey ? `${stateScopeKey}:sec${idx}` : undefined}
                hideHeading={isSingleSection && singleType !== 'callout'}
              />
            ))}
            {topActions && (
              <GenUiActionBar sec={{ actions: topActions }} onAction={onAction} />
            )}
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 2. Sandboxed HTML Widget & Agent Embed Renderers (Dynamic Host CSS Tokens)
// ============================================================================

const DEFAULT_WIDGET_CAP_PX = 520;
const MIN_WIDGET_HEIGHT_PX = 120;
const MAX_WIDGET_HEIGHT_PX = 1200;

function readDocumentIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return (
    el.getAttribute('data-theme') === 'dark' ||
    el.classList.contains('dark')
  );
}

function readHostGenerativeUiThemeVars(isDark: boolean): Record<string, string> {
  const cs =
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null;

  const pick = (name: string, fallback: string): string => {
    const val = cs?.getPropertyValue(name).trim();
    return val || fallback;
  };

  const bgCanvas = pick('--canvas-bg', isDark ? '#161618' : '#f3f3f5');
  const bgPanel = pick('--panel-bg', isDark ? '#1f1f22' : '#fcfcfd');
  const bgCard = pick('--card-bg', isDark ? '#26262a' : '#ffffff');
  const bgSecondary = pick('--bg-secondary', isDark ? '#26262b' : '#f2f2f5');
  const bgTertiary = pick('--bg-tertiary', isDark ? '#2c2c31' : '#ececef');
  const borderSecondary = pick('--border-secondary', isDark ? '#2e2e34' : '#e6e6eb');
  const borderPrimary = pick('--border-primary', isDark ? '#3c3c44' : '#d7d7de');
  const fgPrimary = pick('--fg-primary', isDark ? '#ececef' : '#18181b');
  const fgSecondary = pick('--fg-secondary', isDark ? '#a1a1aa' : '#63636e');
  const fgTertiary = pick('--fg-tertiary', isDark ? '#71717a' : '#94949f');
  const primary = pick('--primary', isDark ? '#5c7cfa' : '#3b5bdb');
  const primaryText = pick('--primary-text', '#ffffff');
  const primarySoft = pick(
    '--primary-soft',
    isDark ? 'rgba(92, 124, 250, 0.14)' : 'rgba(59, 91, 219, 0.085)',
  );
  const success = pick('--success', isDark ? '#40c057' : '#22a04b');
  const warning = pick('--warning', isDark ? '#fab005' : '#c27803');
  const danger = pick('--danger', isDark ? '#ff6b6b' : '#dc3545');
  const important = pick('--important', isDark ? '#9775fa' : '#7950f2');
  const fontUi = pick(
    '--font-ui',
    '"Inter", "Segoe UI", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif',
  );
  const fontCode = pick(
    '--font-code',
    '"Geist Mono", "Cascadia Code", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  );

  return {
    '--background': bgCanvas,
    '--content': bgPanel,
    '--card': bgCard,
    '--sidebar': bgSecondary,
    '--card-border': borderSecondary,
    '--border': borderPrimary,
    '--foreground': fgPrimary,
    '--muted-foreground': fgSecondary,
    '--placeholder': fgTertiary,
    '--code-foreground': fgPrimary,
    '--primary': primary,
    '--primary-foreground': primaryText,
    '--secondary': bgTertiary,
    '--secondary-foreground': fgPrimary,
    '--accent': primarySoft,
    '--link': primary,
    '--success': success,
    '--warning': warning,
    '--error': danger,
    '--danger': danger,
    '--important': important,
    '--chart-1': primary,
    '--chart-2': success,
    '--chart-3': warning,
    '--chart-4': important,
    '--chart-5': isDark ? '#20c997' : '#0ca678',
    '--chart-6': isDark ? '#ff8787' : '#e8590c',
    '--font-ui': fontUi,
    '--font-code': fontCode,
  };
}

function wrapSandboxedWidgetHtml(rawHtml: string, initialDark: boolean, widgetId: string): string {
  const vars = readHostGenerativeUiThemeVars(initialDark);
  const themeName = initialDark ? 'dark' : 'light';
  const cssVarDecl = Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');

  const injectedStyle = `<style id="captain-genui-theme">
:root {
  color-scheme: ${themeName};
${cssVarDecl}
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-ui);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
</style>`;

  const injectedBridgeScript = `<script id="captain-genui-bridge">
(function () {
  var WIDGET_ID = ${JSON.stringify(widgetId)};
  var currentDark = ${initialDark ? 'true' : 'false'};
  var root = document.documentElement;
  function applyThemeState(isDark, varsMap) {
    currentDark = !!isDark;
    var theme = currentDark ? 'dark' : 'light';
    root.setAttribute('data-theme', theme);
    root.classList.toggle('dark', currentDark);
    root.classList.toggle('light', !currentDark);
    root.style.colorScheme = theme;
    if (varsMap && typeof varsMap === 'object') {
      var keys = Object.keys(varsMap);
      for (var i = 0; i < keys.length; i++) {
        root.style.setProperty(keys[i], varsMap[keys[i]]);
      }
    }
  }
  applyThemeState(currentDark, null);

  function postToHost(payload) {
    try {
      window.parent.postMessage(Object.assign({ widgetId: WIDGET_ID }, payload), '*');
    } catch (e) {}
  }

  window.captainUI = Object.freeze({
    fillPrompt: function (text, context) {
      postToHost({
        type: 'captain-widget-sdk',
        action: 'fill_prompt',
        text: String(text == null ? '' : text),
        context: context
      });
    },
    proposeAction: function (labelOrPayload, maybePayload) {
      var payload = {};
      if (typeof labelOrPayload === 'string') {
        if (maybePayload && typeof maybePayload === 'object') {
          payload = Object.assign({ label: labelOrPayload }, maybePayload);
        } else {
          payload = { label: '确认发送指令', type: 'send_prompt', text: labelOrPayload };
        }
      } else if (labelOrPayload && typeof labelOrPayload === 'object') {
        payload = Object.assign({}, labelOrPayload);
      }
      postToHost({
        type: 'captain-widget-sdk',
        action: 'propose_action',
        payload: payload
      });
    },
    copyText: function (text) {
      postToHost({
        type: 'captain-widget-sdk',
        action: 'copy',
        text: String(text == null ? '' : text)
      });
    },
    downloadFile: function (filename, content, mimeType) {
      postToHost({
        type: 'captain-widget-sdk',
        action: 'download',
        filename: String(filename || 'export.txt'),
        content: String(content == null ? '' : content),
        mimeType: mimeType ? String(mimeType) : 'text/plain;charset=utf-8'
      });
    },
    getTheme: function () {
      return { isDark: currentDark, theme: currentDark ? 'dark' : 'light' };
    }
  });

  var lastSentHeight = 0;
  var rafPending = false;
  function postHeight() {
    rafPending = false;
    if (!document.body) return;
    var h = Math.ceil(document.body.scrollHeight || 0);
    if (h > 0 && Math.abs(h - lastSentHeight) >= 1) {
      lastSentHeight = h;
      postToHost({ type: 'captain-widget-resize', height: h });
    }
  }
  function scheduleHeight() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(postHeight);
  }
  function bindResize() {
    if (!document.body) return;
    postHeight();
    if (typeof ResizeObserver !== 'undefined') {
      try {
        var ro = new ResizeObserver(scheduleHeight);
        ro.observe(document.body);
      } catch (e) {}
    }
    window.addEventListener('load', scheduleHeight);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindResize);
  } else {
    bindResize();
  }

  window.addEventListener('message', function (ev) {
    var data = ev && ev.data;
    if (!data || data.widgetId !== WIDGET_ID) return;
    if (data.type === 'captain-theme-update') {
      applyThemeState(!!data.isDark, data.vars);
      try {
        window.dispatchEvent(new CustomEvent('themechange', { detail: { theme: data.isDark ? 'dark' : 'light' } }));
      } catch (e) {}
      scheduleHeight();
    }
  });
})();
<` + `/script>`;

  const headBlock = `${injectedStyle}\n${injectedBridgeScript}`;
  const trimmed = rawHtml.trim();

  if (/<head\b[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<head\b[^>]*>/i, (match) => `${match}\n${headBlock}`);
  }
  if (/<html\b[^>]*>/i.test(trimmed)) {
    return trimmed.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>${headBlock}</head>`);
  }
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${themeName}" class="${themeName}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${headBlock}
</head>
<body>
${trimmed}
</body>
</html>`;
}

interface PendingWidgetProposal {
  label: string;
  summary: string;
  action: GenUiHostAction;
}

function parseWidgetProposal(rawPayload: unknown): PendingWidgetProposal | null {
  if (!isPlainObject(rawPayload)) return null;
  const parsed = parseGenUiActionItem(rawPayload, '执行挂件建议操作');
  if (!parsed || !parsed.hostAction) return null;

  let action = parsed.hostAction;
  if (action.type === 'send_prompt') {
    action = { ...action, requireConfirm: false };
  }

  const summary =
    action.type === 'send_prompt' || action.type === 'fill_prompt'
      ? action.text
      : action.type === 'open_file'
        ? action.path
        : action.type === 'focus_crew'
          ? action.crewCode || action.crewId || '切换船员'
          : action.type === 'open_bridge_tab'
            ? `打开舰桥标签：${action.tab}`
            : action.text;

  return {
    label: parsed.label,
    summary,
    action,
  };
}

export const SandboxedWidgetFrame: React.FC<{
  html: string;
  title?: string;
  badgeText?: string;
  onAction?: (action: GenUiHostAction) => void;
  stateScopeKey?: string;
  defaultExpanded?: boolean;
}> = ({
  html,
  title,
  badgeText = '交互组件',
  onAction,
  stateScopeKey,
  defaultExpanded = false,
}) => {
  const widgetId = useId();
  const modalWidgetId = `${widgetId}-modal`;
  const scopeKey = stateScopeKey ? `${stateScopeKey}:widget` : undefined;
  const cachedInit = getGenUiCachedState<{
    expanded: boolean;
    manualHeightPx: number | null;
    showSource: boolean;
  }>(scopeKey, { expanded: defaultExpanded, manualHeightPx: null, showSource: false });

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const modalIframeRef = useRef<HTMLIFrameElement>(null);
  const initialDarkRef = useRef<boolean>(readDocumentIsDark());

  const [contentHeight, setContentHeight] = useState<number>(220);
  const [manualHeightPx, setManualHeightPx] = useState<number | null>(() => cachedInit.manualHeightPx);
  const [expanded, setExpanded] = useState<boolean>(() => cachedInit.expanded);
  const [showSource, setShowSource] = useState<boolean>(() => cachedInit.showSource);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<PendingWidgetProposal | null>(null);
  const [sdkNotice, setSdkNotice] = useState<string | null>(null);
  const sdkTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setGenUiCachedState(scopeKey, { expanded, manualHeightPx, showSource });
  }, [scopeKey, expanded, manualHeightPx, showSource]);

  useEffect(() => {
    return () => {
      if (sdkTimerRef.current !== null) window.clearTimeout(sdkTimerRef.current);
    };
  }, []);

  const flashSdkNotice = useCallback((msg: string) => {
    setSdkNotice(msg);
    if (sdkTimerRef.current !== null) window.clearTimeout(sdkTimerRef.current);
    sdkTimerRef.current = window.setTimeout(() => {
      setSdkNotice(null);
      sdkTimerRef.current = null;
    }, 2000);
  }, []);

  const srcDoc = useMemo(
    () => wrapSandboxedWidgetHtml(html, initialDarkRef.current, widgetId),
    [html, widgetId],
  );

  const modalSrcDoc = useMemo(
    () => (fullscreen ? wrapSandboxedWidgetHtml(html, readDocumentIsDark(), modalWidgetId) : ''),
    [fullscreen, html, modalWidgetId],
  );

  const pushThemeToWindow = useCallback((win: Window | null | undefined, targetId: string) => {
    if (!win) return;
    const isDark = readDocumentIsDark();
    win.postMessage(
      {
        type: 'captain-theme-update',
        widgetId: targetId,
        isDark,
        vars: readHostGenerativeUiThemeVars(isDark),
      },
      '*',
    );
  }, []);

  // Sync host data-theme mutations to sandboxed iframe in real time
  useEffect(() => {
    const syncBoth = () => {
      window.requestAnimationFrame(() => {
        pushThemeToWindow(iframeRef.current?.contentWindow, widgetId);
        pushThemeToWindow(modalIframeRef.current?.contentWindow, modalWidgetId);
      });
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.attributeName === 'data-theme' || m.attributeName === 'class') {
          syncBoth();
          break;
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => observer.disconnect();
  }, [widgetId, modalWidgetId, pushThemeToWindow]);

  // Listen for iframe ResizeObserver height reports and controlled window.captainUI SDK messages
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const inlineWin = iframeRef.current?.contentWindow;
      const modalWin = modalIframeRef.current?.contentWindow;
      const fromInline = Boolean(inlineWin && ev.source === inlineWin);
      const fromModal = Boolean(modalWin && ev.source === modalWin);
      if (!fromInline && !fromModal) return;

      const data = ev.data as Record<string, unknown> | null;
      if (!data) return;
      const expectedId = fromModal ? modalWidgetId : widgetId;
      if (data.widgetId !== expectedId) return;

      if (data.type === 'captain-widget-resize' && fromInline) {
        if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
          setContentHeight(Math.max(80, Math.ceil(data.height)));
        }
        return;
      }

      if (data.type === 'captain-widget-sdk') {
        const actionName = asString(data.action);
        if (actionName === 'fill_prompt') {
          const text = asString(data.text);
          if (!text.trim()) return;
          const act: GenUiHostAction = {
            type: 'fill_prompt',
            text,
            source: 'widget',
            ...(data.context !== undefined ? { context: data.context } : {}),
          };
          if (onAction) onAction(act);
          else emitHostActionFallback(act);
          flashSdkNotice('已填入输入框');
        } else if (actionName === 'copy') {
          const text = asString(data.text);
          if (!text) return;
          void copyPlainText(text).then((ok) => {
            if (ok) flashSdkNotice('已复制内容到剪贴板');
          });
        } else if (actionName === 'download') {
          const filename = asString(data.filename || 'widget-export.txt');
          const content = asString(data.content);
          const mimeType = asString(data.mimeType || 'text/plain;charset=utf-8');
          if (content.length <= 5 * 1024 * 1024) {
            triggerBrowserDownload(filename, content, mimeType);
            flashSdkNotice(`已导出 ${sanitizeDownloadFilename(filename, 'widget-export.txt')}`);
          }
        } else if (actionName === 'propose_action') {
          const proposal = parseWidgetProposal(data.payload);
          if (proposal) {
            setPendingProposal(proposal);
          }
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId, modalWidgetId, onAction, flashSdkNotice]);

  useEffect(() => {
    if (!fullscreen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [fullscreen]);

  const appliedHeight =
    manualHeightPx !== null
      ? manualHeightPx
      : expanded
        ? Math.max(contentHeight, 120)
        : Math.min(Math.max(contentHeight, 80), DEFAULT_WIDGET_CAP_PX);
  const canExpand = contentHeight > DEFAULT_WIDGET_CAP_PX || manualHeightPx !== null;

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (showSource) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = appliedHeight;
    setIsResizing(true);

    const onMove = (moveEv: PointerEvent) => {
      const next = Math.min(
        MAX_WIDGET_HEIGHT_PX,
        Math.max(MIN_WIDGET_HEIGHT_PX, Math.round(startH + (moveEv.clientY - startY))),
      );
      setManualHeightPx(next);
    };

    const onUp = () => {
      setIsResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleExportHtml = () => {
    const cleanTitle = (title || 'widget').replace(/\.html?$/i, '');
    triggerBrowserDownload(`${cleanTitle}.html`, html, 'text/html;charset=utf-8');
  };

  const renderConfirmStrip = () => {
    if (!pendingProposal && !sdkNotice) return null;
    return (
      <div className="genui-widget-confirm-bar" role="status">
        {pendingProposal ? (
          <>
            <div className="genui-widget-confirm-info">
              <span className="genui-pill tone-info">{pendingProposal.label}</span>
              <span className="genui-widget-confirm-text" title={pendingProposal.summary}>
                {pendingProposal.summary}
              </span>
            </div>
            <div className="genui-widget-confirm-actions">
              <button
                type="button"
                className="genui-card-cta-btn is-primary"
                onClick={() => {
                  const act = pendingProposal.action;
                  setPendingProposal(null);
                  if (onAction) onAction(act);
                  else emitHostActionFallback(act);
                }}
              >
                确认执行
              </button>
              {pendingProposal.action.type === 'send_prompt' && (
                <button
                  type="button"
                  className="genui-card-cta-btn is-secondary"
                  onClick={() => {
                    const fillAct: GenUiHostAction = {
                      type: 'fill_prompt',
                      text: pendingProposal.action.type === 'send_prompt' ? pendingProposal.action.text : '',
                      source: 'widget',
                    };
                    setPendingProposal(null);
                    if (onAction) onAction(fillAct);
                    else emitHostActionFallback(fillAct);
                  }}
                >
                  填入输入框
                </button>
              )}
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => setPendingProposal(null)}
              >
                取消
              </button>
            </div>
          </>
        ) : (
          <span className="genui-widget-sdk-notice">{sdkNotice}</span>
        )}
      </div>
    );
  };

  return (
    <div className="genui-root">
      <div className="genui-widget-frame">
        <div className="genui-widget-toolbar">
          <div className="genui-card-title-group">
            <span className="genui-card-badge">
              <IconSparkles size={11} />
              <span>{badgeText}</span>
            </span>
            {title && <span className="genui-card-title">{title}</span>}
          </div>
          <div className="genui-card-actions">
            {!showSource && (
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => setReloadSeq((n) => n + 1)}
                title="刷新重新渲染挂件"
              >
                <IconRefresh size={12} />
              </button>
            )}
            {!showSource && (canExpand || expanded) && (
              <button
                type="button"
                className={`genui-action-btn ${expanded || manualHeightPx !== null ? 'active' : ''}`}
                onClick={() => {
                  if (manualHeightPx !== null) {
                    setManualHeightPx(null);
                  } else {
                    setExpanded((v) => !v);
                  }
                }}
                title={
                  manualHeightPx !== null
                    ? '恢复自动测量高度'
                    : expanded
                      ? '收起至默认高度上限'
                      : '展开全部高度'
                }
              >
                <span>{manualHeightPx !== null ? '自动高' : expanded ? '收起' : '全高'}</span>
              </button>
            )}
            <button
              type="button"
              className="genui-action-btn"
              onClick={handleExportHtml}
              title="导出独立 HTML 文件"
            >
              <span>导出 .html</span>
            </button>
            {showSource && <CopyButton text={html} />}
            <button
              type="button"
              className={`genui-action-btn ${showSource ? 'active' : ''}`}
              onClick={() => setShowSource((v) => !v)}
              title={showSource ? '返回渲染视图' : '查看 HTML 源码'}
            >
              <IconCode size={12} />
              <span>{showSource ? '视图' : '源码'}</span>
            </button>
            <button
              type="button"
              className="genui-action-btn"
              onClick={() => setFullscreen(true)}
              title="全屏弹窗预览"
              aria-label="全屏弹窗预览"
            >
              <IconExpand size={12} />
            </button>
          </div>
        </div>

        {showSource ? (
          <pre className="genui-raw-pre">
            <code>{html}</code>
          </pre>
        ) : (
          <>
            <iframe
              key={reloadSeq}
              ref={iframeRef}
              className="genui-widget-iframe"
              title={title || badgeText}
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              style={{
                height: appliedHeight,
                pointerEvents: isResizing ? 'none' : undefined,
              }}
              onLoad={() => pushThemeToWindow(iframeRef.current?.contentWindow, widgetId)}
            />
            <div
              className={`genui-widget-resize-handle ${isResizing ? 'is-dragging' : ''}`}
              onPointerDown={handleResizePointerDown}
              onDoubleClick={() => setManualHeightPx(null)}
              title="上下拖拽调整挂件高度（双击恢复自适应高度）"
              role="separator"
              aria-orientation="horizontal"
            >
              <span className="genui-widget-resize-grip" />
            </div>
          </>
        )}

        {renderConfirmStrip()}
      </div>

      {fullscreen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="capy-genui-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={title || 'HTML 组件全屏预览'}
            onClick={() => setFullscreen(false)}
          >
            <div className="capy-genui-modal-card is-widget" onClick={(e) => e.stopPropagation()}>
              <div className="capy-genui-modal-head">
                <div className="genui-card-title-group">
                  <span className="genui-card-badge">
                    <IconSparkles size={11} />
                    <span>{badgeText}</span>
                  </span>
                  <span className="genui-card-title">{title || '交互组件预览'}</span>
                </div>
                <div className="genui-card-actions">
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setReloadSeq((n) => n + 1)}
                    title="刷新组件"
                  >
                    <IconRefresh size={12} />
                    <span>刷新</span>
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={handleExportHtml}
                  >
                    <span>导出 .html</span>
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setFullscreen(false)}
                  >
                    <IconClose size={13} />
                    <span>关闭</span>
                  </button>
                </div>
              </div>
              <div className="capy-genui-modal-body is-iframe">
                <iframe
                  key={`modal-${reloadSeq}`}
                  ref={modalIframeRef}
                  className="genui-widget-iframe is-fullscreen"
                  title={title || badgeText}
                  sandbox="allow-scripts"
                  srcDoc={modalSrcDoc}
                  onLoad={() =>
                    pushThemeToWindow(modalIframeRef.current?.contentWindow, modalWidgetId)
                  }
                />
              </div>
              {renderConfirmStrip()}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
};

export interface GenerativeHtmlWidgetProps {
  html: string;
  isClosed: boolean;
  lang?: string;
  title?: string;
  onAction?: (action: GenUiHostAction) => void;
  stateScopeKey?: string;
  defaultExpanded?: boolean;
}

export const GenerativeHtmlWidget: React.FC<GenerativeHtmlWidgetProps> = ({
  html,
  isClosed,
  title,
  onAction,
  stateScopeKey,
  defaultExpanded = false,
}) => {
  if (!isClosed) {
    return (
      <div className="genui-root">
        <div className="genui-card genui-skeleton">
          <div className="genui-skeleton-head">
            <DotMatrix3x3 small />
            <span>正在生成交互式 HTML 组件…</span>
          </div>
          <div className="genui-skeleton-bars">
            <span className="genui-skeleton-bar" style={{ width: '72%' }} />
            <span className="genui-skeleton-bar" style={{ width: '48%' }} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <SandboxedWidgetFrame
      html={html}
      title={title}
      badgeText="HTML 组件"
      onAction={onAction}
      stateScopeKey={stateScopeKey}
      defaultExpanded={defaultExpanded}
    />
  );
};

export interface AgentEmbedWidgetProps {
  src: string;
  workspacePath?: string;
  driveDir?: string;
  onAction?: (action: GenUiHostAction) => void;
  stateScopeKey?: string;
  defaultExpanded?: boolean;
}

export const AgentEmbedWidget: React.FC<AgentEmbedWidgetProps> = ({
  src,
  workspacePath,
  driveDir,
  onAction,
  stateScopeKey,
  defaultExpanded = false,
}) => {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; html: string; resolvedPath: string }
    | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [reloadSeq, setReloadSeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });

    const candidates: string[] = [];
    const primary = resolvePathAgainstBase(src, workspacePath);
    if (primary) candidates.push(primary);
    const secondary = resolvePathAgainstBase(src, driveDir);
    if (secondary && secondary !== primary) candidates.push(secondary);
    if (candidates.length === 0) candidates.push(src);

    const tryRead = async () => {
      let lastErr: unknown = null;
      for (const candidate of candidates) {
        try {
          const res = await bridge.readFilePreview(candidate, 512 * 1024);
          const htmlText = res.text ?? '';
          if (!htmlText.trim()) {
            lastErr = new Error('文件内容为空或不是可读 HTML 文本');
            continue;
          }
          return { htmlText, resolvedPath: res.path || candidate };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? '读取文件失败'));
    };

    void tryRead()
      .then(({ htmlText, resolvedPath }) => {
        if (cancelled) return;
        setState({
          status: 'ready',
          html: htmlText,
          resolvedPath,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setState({
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [src, workspacePath, driveDir, reloadSeq]);

  const fileLabel = useMemo(() => {
    const clean = src.replace(/^file:\/\//i, '').split('#')[0];
    return clean.split(/[\\/]/).filter(Boolean).pop() || src;
  }, [src]);

  if (state.status === 'loading') {
    return (
      <div className="genui-root">
        <div className="genui-card genui-skeleton">
          <div className="genui-skeleton-head">
            <DotMatrix3x3 small />
            <span>正在加载内嵌交互产物 {fileLabel}…</span>
          </div>
        </div>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="genui-root">
        <div className="genui-card genui-fallback-card">
          <div className="genui-card-toolbar">
            <div className="genui-card-title-group">
              <IconAlertCircle size={13} />
              <span className="genui-card-title">内嵌 HTML 产物加载失败</span>
              <span className="genui-card-sub">{fileLabel}</span>
            </div>
            <div className="genui-card-actions">
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => setReloadSeq((n) => n + 1)}
              >
                <IconRefresh size={12} />
                <span>重试</span>
              </button>
            </div>
          </div>
          <div className="genui-fallback-error">{state.message}</div>
        </div>
      </div>
    );
  }

  return (
    <SandboxedWidgetFrame
      html={state.html}
      title={fileLabel}
      badgeText="内嵌组件"
      onAction={onAction}
      stateScopeKey={stateScopeKey}
      defaultExpanded={defaultExpanded}
    />
  );
};
