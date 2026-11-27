import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { bridge } from '../bridge';
import {
  DotMatrix3x3,
  IconAlertCircle,
  IconAlertTriangle,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconCode,
  IconCopy,
  IconExpand,
  IconInfo,
  IconRefresh,
  IconSearch,
  IconSparkles,
} from './Icons';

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
  if (/^(running|active|in_progress|in-progress|working|info|building)$/.test(s) || /进行中|运行中|执行中|处理中/.test(s)) {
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
// 1. Native Structured Generative UI Renderer (```ui / ```genui)
// ============================================================================

export interface GenerativeUiBlockProps {
  raw: string;
  isClosed: boolean;
  lang?: string;
  renderMarkdown?: (md: string) => React.ReactNode;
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
              {delta && (
                <span className={`genui-pill tone-${deltaTone}`}>
                  {delta}
                </span>
              )}
            </div>
            {hint && <div className="genui-metric-hint">{hint}</div>}
          </div>
        );
      })}
    </div>
  );
};

// --- View 2: Searchable & Sortable Table ---
interface TableColDef {
  key: string;
  label: string;
  align?: 'left' | 'center' | 'right';
}

const GenUiTable: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
  const [query, setQuery] = useState('');
  const [sortState, setSortState] = useState<{ colIdx: number; dir: 'asc' | 'desc' } | null>(null);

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
        <span className="genui-table-count">
          {filteredRows.length === normalizedRows.length
            ? `${normalizedRows.length} 行`
            : `${filteredRows.length} / ${normalizedRows.length} 行`}
        </span>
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

// --- View 4: Comparison / Cards ---
const GenUiComparison: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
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
const GenUiStatusList: React.FC<{ sec: Record<string, unknown> }> = ({ sec }) => {
  const items = asArray(sec.items ?? sec.checks ?? sec.checklist ?? sec.list).filter(isPlainObject);
  const [filterMode, setFilterMode] = useState<'all' | 'abnormal'>('all');
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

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
  const variantRaw = asString(sec.variant ?? sec.tone ?? sec.level ?? sec.status ?? 'note').toLowerCase();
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

// --- View 7: Tabs ---
const GenUiTabs: React.FC<{
  sec: Record<string, unknown>;
  renderMarkdown?: (md: string) => React.ReactNode;
}> = ({ sec, renderMarkdown }) => {
  const tabs = asArray(sec.tabs ?? sec.items ?? sec.panes).filter(isPlainObject);
  const [activeIdx, setActiveIdx] = useState(0);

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
            <GenUiSection key={ci} sec={child} renderMarkdown={renderMarkdown} />
          ))}
        {nestedSection && <GenUiSection sec={nestedSection} renderMarkdown={renderMarkdown} />}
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
  hideHeading?: boolean;
}> = ({ sec, renderMarkdown, hideHeading = false }) => {
  const type = inferSectionType(sec);
  const title = !hideHeading ? asString(sec.title) : '';
  const subtitle = !hideHeading ? asString(sec.subtitle) : '';

  const renderBody = () => {
    switch (type) {
      case 'metrics':
      case 'kpi':
        return <GenUiMetrics sec={sec} />;
      case 'table':
        return <GenUiTable sec={sec} />;
      case 'timeline':
      case 'steps':
        return <GenUiTimeline sec={sec} />;
      case 'comparison':
      case 'cards':
        return <GenUiComparison sec={sec} />;
      case 'bar-chart':
      case 'bar_chart':
      case 'bars':
      case 'progress':
        return <GenUiBars sec={sec} />;
      case 'status-list':
      case 'status_list':
      case 'checklist':
        return <GenUiStatusList sec={sec} />;
      case 'tabs':
        return <GenUiTabs sec={sec} renderMarkdown={renderMarkdown} />;
      case 'callout':
        return <GenUiCallout sec={sec} renderMarkdown={renderMarkdown} />;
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
                hideHeading={isSingleSection && singleType !== 'callout'}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 2. Sandboxed HTML Widget & Agent Embed Renderers
// ============================================================================

const DEFAULT_WIDGET_CAP_PX = 520;

function readDocumentIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return (
    el.getAttribute('data-theme') === 'dark' ||
    el.classList.contains('dark')
  );
}

function buildGenerativeUiThemeVars(isDark: boolean): Record<string, string> {
  if (isDark) {
    return {
      '--background': '#1f1f1f',
      '--content': '#1f1f1f',
      '--card': '#252628',
      '--sidebar': '#252628',
      '--card-border': '#35373a',
      '--border': '#444746',
      '--foreground': '#e8eaed',
      '--muted-foreground': '#9aa0a6',
      '--placeholder': '#80868b',
      '--code-foreground': '#e8eaed',
      '--primary': '#8ab4f8',
      '--primary-foreground': '#1f1f1f',
      '--secondary': '#303134',
      '--secondary-foreground': '#e8eaed',
      '--accent': 'rgba(138, 180, 248, 0.14)',
      '--link': '#8ab4f8',
      '--success': '#81c995',
      '--warning': '#fdd663',
      '--error': '#f28b82',
      '--chart-1': '#8ab4f8',
      '--chart-2': '#81c995',
      '--chart-3': '#fdd663',
      '--chart-4': '#c58af9',
      '--chart-5': '#4db6ac',
      '--chart-6': '#ffb74d',
    };
  }
  return {
    '--background': '#ffffff',
    '--content': '#ffffff',
    '--card': '#f8f9fa',
    '--sidebar': '#f4f5f7',
    '--card-border': '#e8eaed',
    '--border': '#dadce0',
    '--foreground': '#1f1f1f',
    '--muted-foreground': '#5f6368',
    '--placeholder': '#80868b',
    '--code-foreground': '#1f1f1f',
    '--primary': '#1a73e8',
    '--primary-foreground': '#ffffff',
    '--secondary': '#eef0f3',
    '--secondary-foreground': '#1f1f1f',
    '--accent': 'rgba(26, 115, 232, 0.08)',
    '--link': '#1a73e8',
    '--success': '#188038',
    '--warning': '#b06000',
    '--error': '#d93025',
    '--chart-1': '#1a73e8',
    '--chart-2': '#1e8e3e',
    '--chart-3': '#f9ab00',
    '--chart-4': '#9334e6',
    '--chart-5': '#00897b',
    '--chart-6': '#e37400',
  };
}

function wrapSandboxedWidgetHtml(rawHtml: string, initialDark: boolean, widgetId: string): string {
  const vars = buildGenerativeUiThemeVars(initialDark);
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
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
</style>`;

  const injectedBridgeScript = `<script id="captain-genui-bridge">
(function () {
  var WIDGET_ID = ${JSON.stringify(widgetId)};
  var root = document.documentElement;
  function applyThemeState(isDark, varsMap) {
    var theme = isDark ? 'dark' : 'light';
    root.setAttribute('data-theme', theme);
    root.classList.toggle('dark', !!isDark);
    root.classList.toggle('light', !isDark);
    root.style.colorScheme = theme;
    if (varsMap && typeof varsMap === 'object') {
      var keys = Object.keys(varsMap);
      for (var i = 0; i < keys.length; i++) {
        root.style.setProperty(keys[i], varsMap[keys[i]]);
      }
    }
  }
  applyThemeState(${initialDark ? 'true' : 'false'}, null);

  var lastSentHeight = 0;
  var rafPending = false;
  function postHeight() {
    rafPending = false;
    if (!document.body) return;
    var h = Math.ceil(document.body.scrollHeight || 0);
    if (h > 0 && Math.abs(h - lastSentHeight) >= 1) {
      lastSentHeight = h;
      try {
        window.parent.postMessage({ type: 'captain-widget-resize', widgetId: WIDGET_ID, height: h }, '*');
      } catch (e) {}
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

const SandboxedWidgetFrame: React.FC<{
  html: string;
  title?: string;
  badgeText?: string;
}> = ({ html, title, badgeText = '交互组件' }) => {
  const widgetId = useId();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialDarkRef = useRef<boolean>(readDocumentIsDark());
  const [contentHeight, setContentHeight] = useState<number>(220);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);

  const srcDoc = useMemo(
    () => wrapSandboxedWidgetHtml(html, initialDarkRef.current, widgetId),
    [html, widgetId],
  );

  // Sync host data-theme mutations to sandboxed iframe in real time
  useEffect(() => {
    const pushTheme = () => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const isDark = readDocumentIsDark();
      win.postMessage(
        {
          type: 'captain-theme-update',
          widgetId,
          isDark,
          vars: buildGenerativeUiThemeVars(isDark),
        },
        '*',
      );
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.attributeName === 'data-theme' || m.attributeName === 'class') {
          pushTheme();
          break;
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => observer.disconnect();
  }, [widgetId]);

  // Listen for iframe ResizeObserver height reports
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const data = ev.data as { type?: string; widgetId?: string; height?: number } | null;
      if (!data || data.type !== 'captain-widget-resize' || data.widgetId !== widgetId) return;
      if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
        setContentHeight(Math.max(80, Math.ceil(data.height)));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId]);

  const appliedHeight = expanded
    ? Math.max(contentHeight, 120)
    : Math.min(Math.max(contentHeight, 80), DEFAULT_WIDGET_CAP_PX);
  const canExpand = contentHeight > DEFAULT_WIDGET_CAP_PX;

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
            {!showSource && (canExpand || expanded) && (
              <button
                type="button"
                className={`genui-action-btn ${expanded ? 'active' : ''}`}
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? '收起至默认高度上限' : '展开全部高度'}
              >
                <IconExpand size={12} />
                <span>{expanded ? '收起' : '展开全高'}</span>
              </button>
            )}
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
          </div>
        </div>

        {showSource ? (
          <pre className="genui-raw-pre">
            <code>{html}</code>
          </pre>
        ) : (
          <iframe
            ref={iframeRef}
            className="genui-widget-iframe"
            title={title || badgeText}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            style={{ height: appliedHeight }}
            onLoad={() => {
              const win = iframeRef.current?.contentWindow;
              if (!win) return;
              const isDark = readDocumentIsDark();
              win.postMessage(
                {
                  type: 'captain-theme-update',
                  widgetId,
                  isDark,
                  vars: buildGenerativeUiThemeVars(isDark),
                },
                '*',
              );
            }}
          />
        )}
      </div>
    </div>
  );
};

export interface GenerativeHtmlWidgetProps {
  html: string;
  isClosed: boolean;
  lang?: string;
  title?: string;
}

export const GenerativeHtmlWidget: React.FC<GenerativeHtmlWidgetProps> = ({
  html,
  isClosed,
  title,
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

  return <SandboxedWidgetFrame html={html} title={title} badgeText="HTML 组件" />;
};

export interface AgentEmbedWidgetProps {
  src: string;
}

export const AgentEmbedWidget: React.FC<AgentEmbedWidgetProps> = ({ src }) => {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; html: string; resolvedPath: string }
    | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [reloadSeq, setReloadSeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    const rawPath = src.replace(/^file:\/\//i, '').split('#')[0];
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // keep raw
    }
    const localPath = /^\/[A-Za-z]:/.test(decodedPath)
      ? decodedPath.slice(1).replace(/\//g, '\\')
      : /^[A-Za-z]:/.test(decodedPath)
        ? decodedPath.replace(/\//g, '\\')
        : decodedPath;

    void bridge
      .readFilePreview(localPath, 512 * 1024)
      .then((res) => {
        if (cancelled) return;
        const htmlText = res.text ?? '';
        if (!htmlText.trim()) {
          setState({ status: 'error', message: '文件内容为空或不是可读 HTML 文本' });
          return;
        }
        setState({
          status: 'ready',
          html: htmlText,
          resolvedPath: res.path || localPath,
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
  }, [src, reloadSeq]);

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
    />
  );
};
