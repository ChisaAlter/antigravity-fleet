import React, { Suspense, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { bridge } from '../bridge';
import {
  AgentEmbedWidget,
  GenerativeHtmlWidget,
  GenerativeUiBlock,
  getGenUiCachedState,
  resolvePathAgainstBase,
  setGenUiCachedState,
  type GenUiHostAction,
} from './GenerativeUI';
import type { OpenUiHostAction } from './OpenUiAdapter';
import {
  DotMatrix3x3,
  IconAlertTriangle,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCopy,
  IconInfo,
  IconRefresh,
  IconSparkles,
} from './Icons';

const LazyOpenUiBlock = React.lazy(() =>
  import('./OpenUiAdapter').then((m) => ({ default: m.OpenUiBlock })),
);
const LazyMermaidBlock = React.lazy(() => import('./markdown/MermaidBlock'));
const LazyMathBlock = React.lazy(() => import('./markdown/MathBlock'));
const LazyCodeHighlightBlock = React.lazy(() => import('./markdown/CodeHighlightBlock'));

export interface MarkdownProps {
  text: string;
  streaming?: boolean;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
  workspacePath?: string;
  driveDir?: string;
  stateScopeKey?: string;
  headingIdPrefix?: string;
}

interface MarkdownContextValue {
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
  workspacePath?: string;
  driveDir?: string;
  stateScopeKey?: string;
}

const MarkdownRenderContext = createContext<MarkdownContextValue>({});

const OpenUiLazyRenderer: React.FC<{
  response: string;
  isStreaming: boolean;
  onGenUiAction?: (action: GenUiHostAction) => void;
  stateScopeKey?: string;
}> = ({ response, isStreaming, onGenUiAction, stateScopeKey }) => {
  const scopeKey = stateScopeKey ? `${stateScopeKey}:openui` : undefined;
  const initialState = useMemo(
    () => getGenUiCachedState<Record<string, unknown> | undefined>(scopeKey, undefined),
    // Read cached state when component mounts or scope changes
    [scopeKey],
  );

  const handleOpenUiAction = useMemo(() => {
    return (act: OpenUiHostAction) => {
      let hostAction: GenUiHostAction;
      if (act.type === 'fill_prompt') {
        hostAction = {
          type: 'fill_prompt',
          text: act.text,
          source: act.sourceActionType,
          context: act.context,
        };
      } else if (act.type === 'propose_send') {
        hostAction = {
          type: 'send_prompt',
          text: act.text,
          requireConfirm: true,
          source: act.sourceActionType,
          context: act.context,
        };
      } else {
        hostAction = {
          type: 'copy',
          text: act.text,
        };
      }
      if (onGenUiAction) {
        onGenUiAction(hostAction);
      } else if (hostAction.type === 'fill_prompt' && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('captain-insert-prompt', {
            detail: { text: hostAction.text, focus: true },
          }),
        );
      }
    };
  }, [onGenUiAction]);

  const handleStateUpdate = useMemo(
    () => (state: Record<string, unknown>) => {
      setGenUiCachedState(scopeKey, state);
    },
    [scopeKey],
  );

  return (
    <Suspense
      fallback={
        <div className="genui-root">
          <div className="genui-card genui-skeleton">
            <div className="genui-skeleton-head">
              <DotMatrix3x3 small />
              <span>{isStreaming ? '正在生成 OpenUI 交互视图…' : '正在加载 OpenUI 视图引擎…'}</span>
            </div>
            <div className="genui-skeleton-bars">
              <span className="genui-skeleton-bar" style={{ width: '74%' }} />
              <span className="genui-skeleton-bar" style={{ width: '52%' }} />
            </div>
          </div>
        </div>
      }
    >
      <LazyOpenUiBlock
        response={response}
        isStreaming={isStreaming}
        onAction={handleOpenUiAction}
        initialState={initialState}
        onStateUpdate={handleStateUpdate}
      />
    </Suspense>
  );
};

// ============================================================================
// Image Cache & Preview (with Local Workspace/Drive File Resolution)
// ============================================================================

const IMAGE_PREVIEW_CACHE = new Map<string, string>();
const IMAGE_INFLIGHT_CACHE = new Map<string, Promise<string>>();
const MAX_IMAGE_CACHE = 80;

function cacheResolvedImage(key: string, dataUri: string): void {
  if (IMAGE_PREVIEW_CACHE.has(key)) {
    IMAGE_PREVIEW_CACHE.delete(key);
  } else if (IMAGE_PREVIEW_CACHE.size >= MAX_IMAGE_CACHE) {
    const oldest = IMAGE_PREVIEW_CACHE.keys().next().value;
    if (oldest !== undefined) IMAGE_PREVIEW_CACHE.delete(oldest);
  }
  IMAGE_PREVIEW_CACHE.set(key, dataUri);
}

function isDirectWebOrDataImageUrl(src: string): boolean {
  const trimmed = src.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,/i.test(trimmed)) return true;
  if (/^blob:/i.test(trimmed)) return true;
  return false;
}

function isUnsafeUriScheme(src: string): boolean {
  const trimmed = src.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) return false;
  const scheme = schemeMatch[1].toLowerCase();
  return scheme !== 'http' && scheme !== 'https' && scheme !== 'file' && scheme !== 'data' && scheme !== 'blob';
}

async function resolveLocalImageSrc(
  rawSrc: string,
  workspacePath?: string,
  driveDir?: string,
): Promise<string> {
  const cacheKey = `${workspacePath ?? ''}\0${driveDir ?? ''}\0${rawSrc}`;
  const hit = IMAGE_PREVIEW_CACHE.get(cacheKey);
  if (hit) return hit;
  const inflight = IMAGE_INFLIGHT_CACHE.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    const candidates: string[] = [];
    const primary = resolvePathAgainstBase(rawSrc, workspacePath);
    if (primary) candidates.push(primary);
    const secondary = resolvePathAgainstBase(rawSrc, driveDir);
    if (secondary && secondary !== primary) candidates.push(secondary);
    if (candidates.length === 0) candidates.push(rawSrc);

    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        const res = await bridge.readFilePreview(candidate, 8 * 1024 * 1024);
        if (res.data) {
          const dataUri = res.data.startsWith('data:')
            ? res.data
            : `data:${res.mimeType || 'image/png'};base64,${res.data}`;
          cacheResolvedImage(cacheKey, dataUri);
          return dataUri;
        }
        if (res.text && res.mimeType === 'image/svg+xml') {
          const svgUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.text)}`;
          cacheResolvedImage(cacheKey, svgUri);
          return svgUri;
        }
        lastError = new Error('目标文件不是有效的图片内容');
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '加载图片失败'));
  })();

  IMAGE_INFLIGHT_CACHE.set(cacheKey, task);
  try {
    return await task;
  } finally {
    IMAGE_INFLIGHT_CACHE.delete(cacheKey);
  }
}

const MarkdownImage: React.FC<{ src: string; alt: string; title?: string }> = ({
  src,
  alt,
  title,
}) => {
  const ctx = useContext(MarkdownRenderContext);
  const direct = isDirectWebOrDataImageUrl(src);
  const unsafe = !direct && isUnsafeUriScheme(src);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => {
    if (direct) return src.trim();
    const cacheKey = `${ctx.workspacePath ?? ''}\0${ctx.driveDir ?? ''}\0${src}`;
    return IMAGE_PREVIEW_CACHE.get(cacheKey) ?? null;
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(unsafe ? '不支持的图片链接协议' : null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    if (direct) {
      setResolvedSrc(src.trim());
      setErrorMsg(null);
      return;
    }
    if (unsafe) {
      setResolvedSrc(null);
      setErrorMsg('不支持的图片链接协议');
      return;
    }

    let cancelled = false;
    setErrorMsg(null);
    void resolveLocalImageSrc(src, ctx.workspacePath, ctx.driveDir)
      .then((uri) => {
        if (cancelled) return;
        setResolvedSrc(uri);
      })
      .catch((err) => {
        if (cancelled) return;
        setResolvedSrc(null);
        setErrorMsg(err instanceof Error ? err.message : '图片加载失败');
      });

    return () => {
      cancelled = true;
    };
  }, [src, direct, unsafe, ctx.workspacePath, ctx.driveDir, retrySeq]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [lightboxOpen]);

  const handleOpenPreview = () => {
    if (!resolvedSrc) return;
    if (ctx.onPreviewImage) {
      ctx.onPreviewImage(resolvedSrc, alt);
    } else {
      setLightboxOpen(true);
    }
  };

  if (errorMsg) {
    return (
      <span className="md-image-error" title={`${src} · ${errorMsg}`}>
        <span>图片无法加载：{alt || src}</span>
        {!unsafe && (
          <button
            type="button"
            className="md-image-retry-btn"
            onClick={() => setRetrySeq((n) => n + 1)}
            title="重试加载图片"
          >
            <IconRefresh size={11} />
          </button>
        )}
      </span>
    );
  }

  if (!resolvedSrc) {
    return (
      <span className="md-image-loading">
        <DotMatrix3x3 small />
        <span>正在加载图片 {alt || src}…</span>
      </span>
    );
  }

  return (
    <>
      <span className="md-image-wrap">
        <img
          src={resolvedSrc}
          alt={alt}
          title={title || alt || src}
          className="md-image"
          loading="lazy"
          onClick={handleOpenPreview}
          onError={() => setErrorMsg('图片解码失败')}
        />
        {alt && <span className="md-image-caption">{alt}</span>}
      </span>

      {lightboxOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="capy-genui-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={alt || '图片预览'}
            onClick={() => setLightboxOpen(false)}
          >
            <div className="capy-image-lightbox" onClick={(e) => e.stopPropagation()}>
              <div className="capy-genui-modal-head">
                <span className="genui-card-title">{alt || '图片预览'}</span>
                <button
                  type="button"
                  className="genui-action-btn"
                  onClick={() => setLightboxOpen(false)}
                >
                  <IconClose size={13} />
                  <span>关闭</span>
                </button>
              </div>
              <div className="capy-image-lightbox-body">
                <img src={resolvedSrc} alt={alt} className="capy-image-lightbox-img" />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};

// ============================================================================
// File Link Pills & Link Parsing
// ============================================================================

function parseFileUriDisplay(uri: string, rawLabel: string): { display: string; fullPath: string } {
  const cleanLabel = rawLabel.replace(/^`|`$/g, '').trim();
  const hashIdx = uri.indexOf('#');
  const hashPart = hashIdx >= 0 ? uri.slice(hashIdx + 1) : '';
  const withoutScheme = (hashIdx >= 0 ? uri.slice(0, hashIdx) : uri).replace(/^file:\/\//i, '');
  let decodedPath = withoutScheme;
  try {
    decodedPath = decodeURIComponent(withoutScheme);
  } catch {
    // keep raw if malformed percent encoding
  }
  const fullPath = /^\/[A-Za-z]:/.test(decodedPath)
    ? decodedPath.slice(1).replace(/\//g, '\\')
    : /^[A-Za-z]:/.test(decodedPath)
      ? decodedPath.replace(/\//g, '\\')
      : decodedPath;
  const baseName = fullPath.split(/[\\/]/).filter(Boolean).pop() || fullPath;

  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hashPart);
  const lineSuffix = lineMatch ? (lineMatch[2] ? `:${lineMatch[1]}-${lineMatch[2]}` : `:${lineMatch[1]}`) : '';

  const isBareUrlOrLongPath =
    !cleanLabel ||
    /^file:\/\//i.test(cleanLabel) ||
    /[\\/]/.test(cleanLabel) ||
    cleanLabel.length > 48;

  const display = isBareUrlOrLongPath ? `${baseName}${lineSuffix}` : cleanLabel;
  return { display, fullPath: `${fullPath}${lineSuffix}` };
}

const FileLinkPill: React.FC<{ uri: string; label: string; fullPath: string }> = ({
  uri,
  label,
  fullPath,
}) => {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    void bridge.openFileInHost(uri).then((outcome) => {
      if (outcome === 'copied' || outcome === 'failed') {
        setFeedback(outcome);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          setFeedback(null);
          timerRef.current = null;
        }, 1400);
      }
    });
  };

  return (
    <a
      className="md-file-link"
      href={uri}
      title={`${fullPath}（点击打开或复制路径）`}
      onClick={handleClick}
    >
      <span className="md-file-link-name">{label}</span>
      {feedback === 'copied' && <span className="md-file-link-copied">✓ 已复制</span>}
      {feedback === 'failed' && <span className="md-file-link-copied">复制失败</span>}
    </a>
  );
};

interface ParsedMarkdownLink {
  label: string;
  url: string;
  title?: string;
  endIndex: number;
}

const ALLOWED_LINK_SCHEME_RE = /^(?:https?:\/\/|file:\/\/\/|customization:\/\/)/i;

function parseMarkdownDestinationAt(
  line: string,
  startBracketIdx: number,
  allowEmptyLabel: boolean,
  allowAnyUrl: boolean,
): ParsedMarkdownLink | null {
  if (line[startBracketIdx] !== '[') return null;

  let i = startBracketIdx + 1;
  let inCode = false;
  let labelEnd = -1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      i++;
      continue;
    }
    if (!inCode && ch === ']') {
      labelEnd = i;
      break;
    }
    i++;
  }
  if (labelEnd < 0 || line[labelEnd + 1] !== '(') return null;

  const label = line.slice(startBracketIdx + 1, labelEnd);
  if (!allowEmptyLabel && !label) return null;

  let pos = labelEnd + 2;
  let rawDest = '';
  let endIndex = -1;

  if (line[pos] === '<') {
    const closeAngle = line.indexOf('>', pos + 1);
    if (closeAngle >= 0) {
      const restClose = line.indexOf(')', closeAngle + 1);
      if (restClose >= 0) {
        rawDest = line.slice(pos + 1, closeAngle).trim();
        const titleCandidate = line.slice(closeAngle + 1, restClose).trim();
        endIndex = restClose + 1;
        if (titleCandidate) {
          const tMatch = /^["'](.*)["']$/.exec(titleCandidate);
          if (tMatch) {
            return { label, url: rawDest, title: tMatch[1], endIndex };
          }
        }
      }
    }
  }

  if (endIndex < 0) {
    let parenDepth = 1;
    const urlStart = pos;
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === '\\' && pos + 1 < line.length) {
        pos += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          rawDest = line.slice(urlStart, pos).trim();
          endIndex = pos + 1;
          break;
        }
      }
      pos++;
    }
  }

  if (endIndex < 0 || !rawDest) return null;

  let url = rawDest;
  let title: string | undefined;
  const titleMatch = /^(.*?)\s+["']([^"']*)["']\s*$/.exec(rawDest);
  if (titleMatch) {
    url = titleMatch[1].trim();
    title = titleMatch[2];
  }

  if (!url) return null;
  if (!allowAnyUrl) {
    if (!ALLOWED_LINK_SCHEME_RE.test(url)) return null;
    if (!/^file:\/\/\//i.test(url) && /\s/.test(url)) return null;
  }

  return { label, url, ...(title ? { title } : {}), endIndex };
}

function parseMarkdownLinkAt(line: string, startIndex: number): ParsedMarkdownLink | null {
  return parseMarkdownDestinationAt(line, startIndex, false, false);
}

function parseMarkdownImageAt(line: string, startIndex: number): ParsedMarkdownLink | null {
  if (line[startIndex] !== '!' || line[startIndex + 1] !== '[') return null;
  return parseMarkdownDestinationAt(line, startIndex + 1, true, true);
}

function renderLinkNode(
  url: string,
  rawLabel: string,
  keyPrefix: string,
  idx: number,
): React.ReactNode {
  const cleanLabel = rawLabel.replace(/^`|`$/g, '');
  if (/^file:\/\/\//i.test(url)) {
    const { display, fullPath } = parseFileUriDisplay(url, rawLabel);
    return <FileLinkPill key={`${keyPrefix}-f-${idx}`} uri={url} label={display} fullPath={fullPath} />;
  }
  if (/^customization:\/\//i.test(url)) {
    return (
      <span key={`${keyPrefix}-cust-${idx}`} className="md-file-link" title={url}>
        <span className="md-file-link-name">{cleanLabel || url}</span>
      </span>
    );
  }
  return (
    <a
      key={`${keyPrefix}-a-${idx}`}
      className="md-link"
      href={url}
      onClick={(e) => {
        e.preventDefault();
        void bridge.openExternalLink(url);
      }}
    >
      {cleanLabel}
    </a>
  );
}

function trimBalancedBareUrl(rawUrl: string): string {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      let opens = 0;
      let closes = 0;
      for (const ch of url) {
        if (ch === '(') opens++;
        else if (ch === ')') closes++;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function findInlineMathEnd(
  line: string,
  startIndex: number,
): { endIndex: number; tex: string; isDisplay: boolean } | null {
  if (line[startIndex] !== '$') return null;
  if (startIndex > 0 && line[startIndex - 1] === '\\') return null;

  if (line[startIndex + 1] === '$') {
    const closeIdx = line.indexOf('$$', startIndex + 2);
    if (closeIdx > startIndex + 2) {
      const tex = line.slice(startIndex + 2, closeIdx).trim();
      if (!tex) return null;
      return { endIndex: closeIdx + 2, tex, isDisplay: true };
    }
    return null;
  }

  const nextCh = line[startIndex + 1];
  if (!nextCh || /\s/.test(nextCh)) return null;
  for (let i = startIndex + 1; i < line.length; i++) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (line[i] === '$' && i > startIndex + 1) {
      const prevCh = line[i - 1];
      const afterCh = line[i + 1];
      if (!/\s/.test(prevCh) && (!afterCh || !/\d/.test(afterCh))) {
        const tex = line.slice(startIndex + 1, i);
        return { endIndex: i + 1, tex, isDisplay: false };
      }
    }
  }
  return null;
}

function findInlineCodeSpanEnd(line: string, startIndex: number): {
  tickLen: number;
  content: string;
  endIndex: number;
} | null {
  if (line[startIndex] !== '`') return null;
  let tickLen = 0;
  while (startIndex + tickLen < line.length && line[startIndex + tickLen] === '`') {
    tickLen++;
  }
  let scan = startIndex + tickLen;
  while (scan < line.length) {
    if (line[scan] === '`') {
      let runLen = 0;
      while (scan + runLen < line.length && line[scan + runLen] === '`') {
        runLen++;
      }
      if (runLen === tickLen) {
        let content = line.slice(startIndex + tickLen, scan);
        if (
          content.length >= 2 &&
          content.startsWith(' ') &&
          content.endsWith(' ') &&
          /[^ ]/.test(content)
        ) {
          content = content.slice(1, -1);
        }
        return {
          tickLen,
          content,
          endIndex: scan + runLen,
        };
      }
      scan += runLen;
      continue;
    }
    scan++;
  }
  return null;
}

const WORD_CHAR_RE = /[A-Za-z0-9_]/;

function isWordBoundaryChar(ch: string | undefined): boolean {
  return Boolean(ch && WORD_CHAR_RE.test(ch));
}

function findClosingDelimiter(
  line: string,
  startIndex: number,
  delim: '*' | '_',
  doubleDelim: boolean,
): number {
  const step = doubleDelim ? 2 : 1;
  if (doubleDelim) {
    if (line[startIndex] !== delim || line[startIndex + 1] !== delim) return -1;
    if (delim === '_' && isWordBoundaryChar(line[startIndex - 1])) return -1;
    if (/\s/.test(line[startIndex + 2] ?? '')) return -1;
  } else {
    if (line[startIndex] !== delim || line[startIndex + 1] === delim) return -1;
    if (delim === '_' && isWordBoundaryChar(line[startIndex - 1])) return -1;
    if (/\s/.test(line[startIndex + 1] ?? '')) return -1;
  }

  for (let scan = startIndex + step; scan < line.length; scan++) {
    if (line[scan] === '\\' && scan + 1 < line.length) {
      scan++;
      continue;
    }
    if (line[scan] === '`') {
      const codeSpan = findInlineCodeSpanEnd(line, scan);
      if (codeSpan) {
        scan = codeSpan.endIndex - 1;
        continue;
      }
    }
    if (line[scan] === '$') {
      const m = findInlineMathEnd(line, scan);
      if (m) {
        scan = m.endIndex - 1;
        continue;
      }
    }
    if (doubleDelim) {
      if (
        line[scan] === delim &&
        line[scan + 1] === delim &&
        scan > startIndex + 2 &&
        !/\s/.test(line[scan - 1])
      ) {
        if (delim === '_' && isWordBoundaryChar(line[scan + 2])) continue;
        return scan;
      }
    } else {
      if (
        line[scan] === delim &&
        line[scan + 1] !== delim &&
        line[scan - 1] !== delim &&
        scan > startIndex + 1 &&
        !/\s/.test(line[scan - 1])
      ) {
        if (delim === '_' && isWordBoundaryChar(line[scan + 1])) continue;
        return scan;
      }
    }
  }
  return -1;
}

function renderInline(line: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  if (!line) return [];
  const tokens: React.ReactNode[] = [];
  let plainStart = 0;
  let pos = 0;
  let idx = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push(line.slice(plainStart, end));
    }
  };

  while (pos < line.length) {
    const ch = line[pos];

    // 0. Backslash escapes for Markdown punctuation
    if (ch === '\\' && pos + 1 < line.length && /[\\`*_~[\]$!]/.test(line[pos + 1])) {
      flushPlain(pos);
      tokens.push(line[pos + 1]);
      pos += 2;
      plainStart = pos;
      continue;
    }

    // 1. Inline code (`...` or ``...`` / multi-backtick CommonMark code spans)
    if (ch === '`') {
      const codeSpan = findInlineCodeSpanEnd(line, pos);
      if (codeSpan) {
        flushPlain(pos);
        tokens.push(
          <code key={`${keyPrefix}-c-${idx++}`} className="inline-code">
            {codeSpan.content}
          </code>,
        );
        pos = codeSpan.endIndex;
        plainStart = pos;
        continue;
      }
      let runLen = 0;
      while (pos + runLen < line.length && line[pos + runLen] === '`') {
        runLen++;
      }
      pos += runLen;
      continue;
    }

    // 2. Inline math ($...$ or $$...$$) rendered lazily via KaTeX MathBlock
    if (ch === '$') {
      const mathMatch = findInlineMathEnd(line, pos);
      if (mathMatch) {
        flushPlain(pos);
        const curIdx = idx++;
        tokens.push(
          <Suspense
            key={`${keyPrefix}-m-${curIdx}`}
            fallback={<span className="md-math">{line.slice(pos, mathMatch.endIndex)}</span>}
          >
            <LazyMathBlock tex={mathMatch.tex} displayMode={mathMatch.isDisplay} />
          </Suspense>,
        );
        pos = mathMatch.endIndex;
        plainStart = pos;
        continue;
      }
    }

    // 3. Markdown image ![alt](src)
    if (ch === '!' && line[pos + 1] === '[') {
      const parsedImg = parseMarkdownImageAt(line, pos);
      if (parsedImg) {
        flushPlain(pos);
        tokens.push(
          <MarkdownImage
            key={`${keyPrefix}-img-${idx++}`}
            src={parsedImg.url}
            alt={parsedImg.label}
            title={parsedImg.title}
          />,
        );
        pos = parsedImg.endIndex;
        plainStart = pos;
        continue;
      }
    }

    // 4. Markdown link [label](url) with balanced parentheses
    if (ch === '[') {
      const parsedLink = parseMarkdownLinkAt(line, pos);
      if (parsedLink) {
        flushPlain(pos);
        tokens.push(renderLinkNode(parsedLink.url, parsedLink.label, keyPrefix, idx++));
        pos = parsedLink.endIndex;
        plainStart = pos;
        continue;
      }
    }

    // 5. Bare http(s):// link
    if (
      (ch === 'h' || ch === 'H') &&
      (line.startsWith('https://', pos) || line.startsWith('http://', pos)) &&
      (pos === 0 || /[\s([\u4e00-\u9fff>]/.test(line[pos - 1]))
    ) {
      const rest = line.slice(pos);
      const rawMatch = /^https?:\/\/[^\s<>"]+/.exec(rest);
      if (rawMatch) {
        const cleanUrl = trimBalancedBareUrl(rawMatch[0]);
        if (cleanUrl.length > 8) {
          flushPlain(pos);
          tokens.push(renderLinkNode(cleanUrl, cleanUrl, keyPrefix, idx++));
          pos += cleanUrl.length;
          plainStart = pos;
          continue;
        }
      }
    }

    // 6. Bold (**...** or __...__)
    if ((ch === '*' && line[pos + 1] === '*') || (ch === '_' && line[pos + 1] === '_')) {
      const closeBold = findClosingDelimiter(line, pos, ch, true);
      if (closeBold > pos + 2) {
        flushPlain(pos);
        const inner = line.slice(pos + 2, closeBold);
        const curIdx = idx++;
        tokens.push(
          <strong key={`${keyPrefix}-b-${curIdx}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-bi-${curIdx}`, depth + 1) : inner}
          </strong>,
        );
        pos = closeBold + 2;
        plainStart = pos;
        continue;
      }
    }

    // 7. Strikethrough (~~...~~)
    if (ch === '~' && line[pos + 1] === '~') {
      const closeStrike = line.indexOf('~~', pos + 2);
      if (closeStrike > pos + 2) {
        flushPlain(pos);
        const inner = line.slice(pos + 2, closeStrike);
        const curIdx = idx++;
        tokens.push(
          <del key={`${keyPrefix}-s-${curIdx}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-si-${curIdx}`, depth + 1) : inner}
          </del>,
        );
        pos = closeStrike + 2;
        plainStart = pos;
        continue;
      }
    }

    // 8. Italic (*...* or _..._ with snake_case boundary protection)
    if ((ch === '*' || ch === '_') && line[pos + 1] !== ch) {
      const closeItalic = findClosingDelimiter(line, pos, ch, false);
      if (closeItalic > pos + 1) {
        flushPlain(pos);
        const inner = line.slice(pos + 1, closeItalic);
        const curIdx = idx++;
        tokens.push(
          <em key={`${keyPrefix}-i-${curIdx}`}>
            {depth < 3 ? renderInline(inner, `${keyPrefix}-ii-${curIdx}`, depth + 1) : inner}
          </em>,
        );
        pos = closeItalic + 1;
        plainStart = pos;
        continue;
      }
    }

    pos++;
  }

  flushPlain(line.length);
  return tokens;
}

// ============================================================================
// Lists
// ============================================================================

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  text: string;
  checked?: boolean;
}

interface ListFrame {
  indent: number;
  ordered: boolean;
  items: Array<{ key: string; text: string; checked?: boolean; subLists: React.ReactNode[] }>;
}

const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;

function renderListItems(items: ParsedListItem[], keyPrefix: string): React.ReactNode[] {
  if (items.length === 0) return [];
  const rootNodes: React.ReactNode[] = [];
  let frameSeq = 0;

  const finalizeFrame = (frame: ListFrame): React.ReactNode => {
    const Tag = frame.ordered ? 'ol' : 'ul';
    const hasTaskItems = !frame.ordered && frame.items.some((entry) => entry.checked !== undefined);
    return (
      <Tag key={`${keyPrefix}-${frameSeq++}`} className={hasTaskItems ? 'md-task-list' : undefined}>
        {frame.items.map((entry) =>
          entry.checked !== undefined ? (
            <li key={entry.key} className={`md-task-item ${entry.checked ? 'checked' : ''}`}>
              <span
                className={`md-task-checkbox ${entry.checked ? 'checked' : ''}`}
                role="checkbox"
                aria-checked={entry.checked}
                aria-label={entry.checked ? '已完成' : '未完成'}
              >
                {entry.checked ? <IconCheck size={10} /> : null}
              </span>
              <span className="md-task-content">
                <span className={`md-task-text ${entry.checked ? 'checked' : ''}`}>
                  {renderInline(entry.text, entry.key)}
                </span>
                {entry.subLists}
              </span>
            </li>
          ) : (
            <li key={entry.key}>
              {renderInline(entry.text, entry.key)}
              {entry.subLists}
            </li>
          ),
        )}
      </Tag>
    );
  };

  const stack: ListFrame[] = [
    { indent: items[0].indent, ordered: items[0].ordered, items: [] },
  ];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemKey = `${keyPrefix}-li-${i}`;

    while (stack.length > 1 && item.indent < stack[stack.length - 1].indent) {
      const popped = stack.pop()!;
      const node = finalizeFrame(popped);
      const parentItems = stack[stack.length - 1].items;
      if (parentItems.length > 0) {
        parentItems[parentItems.length - 1].subLists.push(node);
      } else {
        rootNodes.push(node);
      }
    }

    let top = stack[stack.length - 1];

    if (stack.length === 1 && item.indent < top.indent) {
      top.indent = item.indent;
    }

    if (item.indent > top.indent && top.items.length > 0) {
      const childFrame: ListFrame = {
        indent: item.indent,
        ordered: item.ordered,
        items: [{ key: itemKey, text: item.text, checked: item.checked, subLists: [] }],
      };
      stack.push(childFrame);
      continue;
    }

    if (item.ordered !== top.ordered) {
      const popped = stack.pop()!;
      const node = finalizeFrame(popped);
      if (stack.length > 0) {
        const parentItems = stack[stack.length - 1].items;
        if (parentItems.length > 0) {
          parentItems[parentItems.length - 1].subLists.push(node);
        } else {
          rootNodes.push(node);
        }
      } else {
        rootNodes.push(node);
      }
      top = {
        indent: item.indent,
        ordered: item.ordered,
        items: [{ key: itemKey, text: item.text, checked: item.checked, subLists: [] }],
      };
      stack.push(top);
      continue;
    }

    top.items.push({ key: itemKey, text: item.text, checked: item.checked, subLists: [] });
  }

  while (stack.length > 1) {
    const popped = stack.pop()!;
    const node = finalizeFrame(popped);
    const parentItems = stack[stack.length - 1].items;
    if (parentItems.length > 0) {
      parentItems[parentItems.length - 1].subLists.push(node);
    } else {
      rootNodes.push(node);
    }
  }
  if (stack.length === 1 && stack[0].items.length > 0) {
    rootNodes.push(finalizeFrame(stack[0]));
  }

  return rootNodes;
}

// ============================================================================
// Lightweight Plain Code Fallback (for unclosed streaming & Suspense fallback)
// ============================================================================

const LONG_CODE_LINE_THRESHOLD = 24;
const COLLAPSED_PREVIEW_LINES = 12;

function fallbackCopyText(text: string): boolean {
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

const PlainCodeBlock: React.FC<{ lang: string; code: string; streaming?: boolean }> = ({
  lang,
  code,
  streaming = false,
}) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const codeLines = code.split('\n');
  const lineCount = codeLines.length;
  const isCollapsible = lineCount > LONG_CODE_LINE_THRESHOLD;
  const displayCode =
    isCollapsible && !expanded
      ? codeLines.slice(0, COLLAPSED_PREVIEW_LINES).join('\n')
      : code;
  const normalizedLang = (lang || 'text').trim().split(/\s+/)[0]?.toLowerCase() || 'text';

  const markCopied = () => {
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  const copy = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(code)
        .then(markCopied)
        .catch(() => {
          fallbackCopyText(code) && markCopied();
        });
    } else {
      fallbackCopyText(code) && markCopied();
    }
  };

  return (
    <div
      className={`md-code-block capy-code-card ${wrapLines ? 'capy-code-wrap-active' : ''} ${
        isCollapsible ? `md-code-collapsible ${expanded ? 'expanded' : 'collapsed'}` : ''
      }`}
    >
      <div className="md-code-head capy-code-header">
        <span className="md-code-lang">
          {normalizedLang}
          {isCollapsible ? ` · ${lineCount} 行` : ''}
          {streaming ? ' · 生成中…' : ''}
        </span>
        <div className="md-code-actions">
          {isCollapsible && (
            <button
              type="button"
              className="md-code-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
              title={expanded ? '收起代码' : `展开全部 ${lineCount} 行`}
            >
              {expanded ? <IconChevDown size={12} /> : <IconChevRight size={12} />}
              <span>{expanded ? '收起' : `展开 (${lineCount} 行)`}</span>
            </button>
          )}
          <button
            type="button"
            className={`md-code-toggle-btn capy-code-wrap-btn ${
              wrapLines ? 'active capy-code-wrap-active' : ''
            }`}
            onClick={() => setWrapLines((v) => !v)}
            aria-pressed={wrapLines}
            title={wrapLines ? '取消自动换行' : '切换自动换行'}
            aria-label={wrapLines ? '取消自动换行' : '切换自动换行'}
          >
            <svg
              width={12}
              height={12}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 6h18" />
              <path d="M3 12h14a3 3 0 1 1 0 6h-4" />
              <path d="M15 15l-3 3 3 3" />
              <path d="M3 18h6" />
            </svg>
          </button>
          <button
            type="button"
            className={`md-code-copy-btn ${copied ? 'copied' : ''}`}
            onClick={copy}
            title={copied ? '已复制代码' : '复制代码'}
            aria-label={copied ? '已复制代码' : '复制代码'}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
        </div>
      </div>
      <pre
        className={`md-code-pre capy-code-body ${wrapLines ? 'capy-code-wrap-active' : ''}`}
        style={
          wrapLines
            ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' }
            : undefined
        }
      >
        <code>{displayCode}</code>
      </pre>
      {isCollapsible && !expanded && (
        <button
          type="button"
          className="md-code-expand-bar"
          onClick={() => setExpanded(true)}
        >
          <span>还有 {lineCount - COLLAPSED_PREVIEW_LINES} 行代码 · 点击展开</span>
        </button>
      )}
    </div>
  );
};

// ============================================================================
// Block Parsing & Splitting
// ============================================================================

const HEADING_LINE_RE = /^(#{1,6})\s+(.*)$/;
const LIST_LINE_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
const HR_LINE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const AGENT_EMBED_LINE_RE =
  /^\s*<agent-embed\b[^>]*\bsrc=(?:"([^"]+)"|'([^']+)')[^>]*>(?:\s*<\/agent-embed>)?\s*$/i;
const ALERT_FIRST_LINE_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;
const BLOCK_MATH_OPEN_RE = /^[ \t]*\$\$[ \t]*$/;
const BLOCK_MATH_SINGLE_LINE_RE = /^[ \t]*\$\$((?:(?!\$\$).)+)\$\$[ \t]*$/;

type AlertVariant = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const ALERT_LABELS: Record<AlertVariant, string> = {
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
};

function matchAgentEmbedLine(line: string): string | null {
  const m = AGENT_EMBED_LINE_RE.exec(line);
  if (!m) return null;
  const src = (m[1] ?? m[2] ?? '').trim();
  return src || null;
}

interface FenceOpen {
  char: '`' | '~';
  length: number;
  lang: string;
}

function matchFenceOpen(line: string): FenceOpen | null {
  const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const fence = m[1];
  const char = fence[0] as '`' | '~';
  const info = m[2];
  if (char === '`' && info.includes('`')) return null;
  return { char, length: fence.length, lang: info.trim() };
}

function isFenceClose(line: string, open: FenceOpen): boolean {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[1][0] === open.char && m[1].length >= open.length;
}

function parseTableRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  if (!lines[idx].includes('|') || !lines[idx + 1].includes('|')) return false;
  const sepCells = parseTableRow(lines[idx + 1]);
  return sepCells.length > 0 && sepCells.every((c) => /^:?-{1,}:?$/.test(c));
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line || line.trim() === '') return true;
  return (
    matchFenceOpen(line) !== null ||
    BLOCK_MATH_OPEN_RE.test(line) ||
    BLOCK_MATH_SINGLE_LINE_RE.test(line) ||
    matchAgentEmbedLine(line) !== null ||
    HR_LINE_RE.test(line) ||
    HEADING_LINE_RE.test(line) ||
    line.startsWith('>') ||
    LIST_LINE_RE.test(line) ||
    isTableStart(lines, idx)
  );
}

export function splitStableMarkdownBlocks(rawText: string): string[] {
  const normalized = rawText.indexOf('\r') >= 0 ? rawText.replace(/\r\n?/g, '\n') : rawText;
  const blocks: string[] = [];
  let blockStart = -1;
  let fence: FenceOpen | null = null;
  let inMathBlock = false;
  let pos = 0;
  const len = normalized.length;

  while (pos <= len) {
    const nl = normalized.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : len;
    const line = normalized.slice(pos, lineEnd);

    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      if (blockStart < 0) blockStart = pos;
    } else if (inMathBlock) {
      if (BLOCK_MATH_OPEN_RE.test(line)) {
        inMathBlock = false;
      }
      if (blockStart < 0) blockStart = pos;
    } else if (line.trim() === '') {
      if (blockStart >= 0) {
        blocks.push(normalized.slice(blockStart, pos));
        blockStart = -1;
      }
    } else {
      if (blockStart < 0) blockStart = pos;
      const open = matchFenceOpen(line);
      if (open) {
        fence = open;
      } else if (BLOCK_MATH_OPEN_RE.test(line)) {
        inMathBlock = true;
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (blockStart >= 0 && blockStart < len) {
    blocks.push(normalized.slice(blockStart));
  }
  return blocks;
}

// ============================================================================
// Anchor Extraction for Enhanced Chat Minimap (H2/H3 + GenUI/OpenUI/Widget Cards)
// ============================================================================

export interface MarkdownAnchorEntry {
  id: string;
  kind: 'heading' | 'card';
  label: string;
  level?: number;
}

function extractGenUiCardLabel(langLower: string, body: string): string {
  if (langLower === 'openui' || langLower === 'openui-lang') {
    const cardMatch = /\bCard\s*\(\s*"([^"\n]{1,64})"/.exec(body) ?? /\bHeader\s*\(\s*"([^"\n]{1,64})"/.exec(body);
    if (cardMatch?.[1]) return cardMatch[1].trim();
    return 'OpenUI 交互视图';
  }
  if (langLower === 'ui' || langLower === 'genui') {
    const titleMatch = /"title"\s*:\s*"([^"\n]{1,64})"/.exec(body);
    if (titleMatch?.[1]) return titleMatch[1].trim();
    return '结构化视图';
  }
  if (langLower === 'widget' || langLower === 'html-widget' || langLower === 'ui-html') {
    const titleTag = /<title>([^<\n]{1,64})<\/title>/i.exec(body) ?? /<h[12][^>]*>([^<\n]{1,64})<\/h[12]>/i.exec(body);
    if (titleTag?.[1]) return titleTag[1].trim();
    return 'HTML 交互组件';
  }
  if (langLower === 'mermaid') {
    return 'Mermaid 图表';
  }
  return '交互产物';
}

export function extractMarkdownAnchors(rawText: string, idPrefix: string): MarkdownAnchorEntry[] {
  if (!rawText || !idPrefix) return [];
  const blocks = splitStableMarkdownBlocks(rawText);
  const anchors: MarkdownAnchorEntry[] = [];

  blocks.forEach((block, blockIdx) => {
    const lines = block.split('\n');
    let i = 0;
    let localHeadingIdx = 0;
    let localCardIdx = 0;

    while (i < lines.length) {
      const line = lines[i];
      const fenceOpen = matchFenceOpen(line);
      if (fenceOpen) {
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !isFenceClose(lines[i], fenceOpen)) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const langLower = fenceOpen.lang.split(/\s+/)[0]?.toLowerCase() ?? '';
        if (
          langLower === 'openui' ||
          langLower === 'openui-lang' ||
          langLower === 'ui' ||
          langLower === 'genui' ||
          langLower === 'widget' ||
          langLower === 'html-widget' ||
          langLower === 'ui-html' ||
          langLower === 'mermaid'
        ) {
          const body = codeLines.join('\n');
          anchors.push({
            id: `${idPrefix}-b${blockIdx}-c${localCardIdx++}`,
            kind: 'card',
            label: extractGenUiCardLabel(langLower, body),
          });
        }
        continue;
      }

      const embedSrc = matchAgentEmbedLine(line);
      if (embedSrc) {
        const baseName = embedSrc.split(/[\\/]/).filter(Boolean).pop() || embedSrc;
        anchors.push({
          id: `${idPrefix}-b${blockIdx}-c${localCardIdx++}`,
          kind: 'card',
          label: baseName,
        });
        i++;
        continue;
      }

      const headingMatch = HEADING_LINE_RE.exec(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const bodyText = headingMatch[2].trim();
        if (bodyText && (level === 2 || level === 3)) {
          anchors.push({
            id: `${idPrefix}-b${blockIdx}-h${localHeadingIdx++}`,
            kind: 'heading',
            label: bodyText.replace(/[`*_~]/g, ''),
            level,
          });
        }
        i++;
        continue;
      }

      i++;
    }
  });

  return anchors;
}

// ============================================================================
// Core Block Renderer
// ============================================================================

const renderNestedMarkdown = (md: string): React.ReactNode => <Markdown text={md} />;

interface RenderNodesOptions {
  ctx: MarkdownContextValue;
  blockIndex: number;
  idPrefix?: string;
  quoteDepth?: number;
}

function renderMarkdownNodes(text: string, opts: RenderNodesOptions): React.ReactNode[] {
  const { ctx, blockIndex, idPrefix, quoteDepth = 0 } = opts;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;
  let localHeadingIdx = 0;
  let localCardIdx = 0;

  while (i < lines.length) {
    const prevI = i;
    const line = lines[i];

    // 1. Fenced code block (``` and ~~~)
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fenceOpen)) {
        codeLines.push(lines[i]);
        i++;
      }
      const isClosed = i < lines.length;
      if (isClosed) i++;
      const langLower = fenceOpen.lang.split(/\s+/)[0]?.toLowerCase() ?? '';
      const rawBody = codeLines.join('\n');
      const cardScopeKey = ctx.stateScopeKey
        ? `${ctx.stateScopeKey}:b${blockIndex}:c${localCardIdx}`
        : undefined;

      if (langLower === 'openui' || langLower === 'openui-lang') {
        const anchorId =
          quoteDepth === 0 && idPrefix
            ? `${idPrefix}-b${blockIndex}-c${localCardIdx++}`
            : undefined;
        nodes.push(
          <div key={`blk-${blockKey++}`} id={anchorId}>
            <OpenUiLazyRenderer
              response={rawBody}
              isStreaming={!isClosed}
              onGenUiAction={ctx.onGenUiAction}
              stateScopeKey={cardScopeKey}
            />
          </div>,
        );
      } else if (langLower === 'ui' || langLower === 'genui') {
        const anchorId =
          quoteDepth === 0 && idPrefix
            ? `${idPrefix}-b${blockIndex}-c${localCardIdx++}`
            : undefined;
        nodes.push(
          <div key={`blk-${blockKey++}`} id={anchorId}>
            <GenerativeUiBlock
              raw={rawBody}
              isClosed={isClosed}
              lang={langLower}
              renderMarkdown={renderNestedMarkdown}
              onAction={ctx.onGenUiAction}
              stateScopeKey={cardScopeKey}
            />
          </div>,
        );
      } else if (
        langLower === 'widget' ||
        langLower === 'html-widget' ||
        langLower === 'ui-html'
      ) {
        const anchorId =
          quoteDepth === 0 && idPrefix
            ? `${idPrefix}-b${blockIndex}-c${localCardIdx++}`
            : undefined;
        nodes.push(
          <div key={`blk-${blockKey++}`} id={anchorId}>
            <GenerativeHtmlWidget
              html={rawBody}
              isClosed={isClosed}
              lang={langLower}
              onAction={ctx.onGenUiAction}
              stateScopeKey={cardScopeKey}
            />
          </div>,
        );
      } else if (langLower === 'mermaid') {
        const anchorId =
          quoteDepth === 0 && idPrefix
            ? `${idPrefix}-b${blockIndex}-c${localCardIdx++}`
            : undefined;
        nodes.push(
          <div key={`blk-${blockKey++}`} id={anchorId}>
            <Suspense fallback={<PlainCodeBlock lang="mermaid" code={rawBody} streaming={!isClosed} />}>
              <LazyMermaidBlock code={rawBody} isClosed={isClosed} />
            </Suspense>
          </div>,
        );
      } else if (
        !isClosed ||
        (!rawBody.includes('\n') &&
          rawBody.length <= 100 &&
          (!langLower || langLower === 'text' || langLower === 'txt' || langLower === 'plain'))
      ) {
        nodes.push(
          <PlainCodeBlock
            key={`blk-${blockKey++}`}
            lang={fenceOpen.lang}
            code={rawBody}
            streaming={!isClosed}
          />,
        );
      } else {
        nodes.push(
          <Suspense
            key={`blk-${blockKey++}`}
            fallback={<PlainCodeBlock lang={fenceOpen.lang} code={rawBody} />}
          >
            <LazyCodeHighlightBlock lang={fenceOpen.lang} code={rawBody} />
          </Suspense>,
        );
      }
      continue;
    }

    // 2. Display Math block ($$ ... $$)
    const singleMath = BLOCK_MATH_SINGLE_LINE_RE.exec(line);
    if (singleMath) {
      const tex = singleMath[1].trim();
      nodes.push(
        <Suspense
          key={`blk-${blockKey++}`}
          fallback={
            <div className="md-math-block md-math-loading">
              <code>{line}</code>
            </div>
          }
        >
          <LazyMathBlock tex={tex} displayMode />
        </Suspense>,
      );
      i++;
      continue;
    }

    if (BLOCK_MATH_OPEN_RE.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !BLOCK_MATH_OPEN_RE.test(lines[i])) {
        mathLines.push(lines[i]);
        i++;
      }
      const isClosed = i < lines.length;
      if (isClosed) i++;
      const tex = mathLines.join('\n').trim();
      if (!isClosed) {
        nodes.push(
          <div key={`blk-${blockKey++}`} className="md-math-block md-math-loading">
            <code>{`$$\n${tex}`}</code>
          </div>,
        );
      } else {
        nodes.push(
          <Suspense
            key={`blk-${blockKey++}`}
            fallback={
              <div className="md-math-block md-math-loading">
                <code>{`$$\n${tex}\n$$`}</code>
              </div>
            }
          >
            <LazyMathBlock tex={tex} displayMode />
          </Suspense>,
        );
      }
      continue;
    }

    // 3. Standalone <agent-embed src="..."></agent-embed>
    const embedSrc = matchAgentEmbedLine(line);
    if (embedSrc) {
      const cardScopeKey = ctx.stateScopeKey
        ? `${ctx.stateScopeKey}:b${blockIndex}:c${localCardIdx}`
        : undefined;
      const anchorId =
        quoteDepth === 0 && idPrefix
          ? `${idPrefix}-b${blockIndex}-c${localCardIdx++}`
          : undefined;
      nodes.push(
        <div key={`blk-${blockKey++}`} id={anchorId}>
          <AgentEmbedWidget
            src={embedSrc}
            workspacePath={ctx.workspacePath}
            driveDir={ctx.driveDir}
            onAction={ctx.onGenUiAction}
            stateScopeKey={cardScopeKey}
          />
        </div>,
      );
      i++;
      continue;
    }

    // 4. Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 5. Horizontal rule
    if (HR_LINE_RE.test(line)) {
      nodes.push(<hr key={`blk-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    // 6. Headings h1-h6
    const headingMatch = HEADING_LINE_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const bodyText = headingMatch[2].trim();
      if (bodyText) {
        const content = renderInline(bodyText, `h-${blockKey}`);
        const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        const anchorId =
          quoteDepth === 0 && idPrefix && (level === 2 || level === 3)
            ? `${idPrefix}-b${blockIndex}-h${localHeadingIdx++}`
            : undefined;
        nodes.push(
          <Tag key={`blk-${blockKey++}`} id={anchorId}>
            {content}
          </Tag>,
        );
      }
      i++;
      continue;
    }

    // 7. Blockquote & GitHub Alerts (supports nested lists, code blocks, tables, math & quotes)
    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>[ \t]?/, ''));
        i++;
      }
      const firstAlertMatch =
        quoteLines.length > 0 ? ALERT_FIRST_LINE_RE.exec(quoteLines[0].trim()) : null;
      if (firstAlertMatch) {
        const alertType = firstAlertMatch[1].toLowerCase() as AlertVariant;
        const firstRest = firstAlertMatch[2].trim();
        const rawBodyLines = [
          ...(firstRest ? [firstRest] : []),
          ...quoteLines.slice(1),
        ];
        const curKey = blockKey++;
        const alertIcon =
          alertType === 'warning' || alertType === 'caution' ? (
            <IconAlertTriangle size={14} />
          ) : alertType === 'tip' ? (
            <IconSparkles size={14} />
          ) : (
            <IconInfo size={14} />
          );
        const bodyContent =
          rawBodyLines.length > 0 && quoteDepth < 4
            ? renderMarkdownNodes(rawBodyLines.join('\n'), {
                ctx,
                blockIndex,
                quoteDepth: quoteDepth + 1,
              })
            : null;
        nodes.push(
          <div key={`blk-${curKey}`} className={`md-alert md-alert-${alertType}`}>
            <div className="md-alert-title">
              {alertIcon}
              <span>{ALERT_LABELS[alertType]}</span>
            </div>
            {bodyContent && <div className="md-alert-body">{bodyContent}</div>}
          </div>,
        );
      } else {
        const curKey = blockKey++;
        const innerText = quoteLines.join('\n');
        const bodyContent =
          quoteDepth < 4
            ? renderMarkdownNodes(innerText, {
                ctx,
                blockIndex,
                quoteDepth: quoteDepth + 1,
              })
            : quoteLines.map((ql, qi) => (
                <p key={qi}>{renderInline(ql, `q-${curKey}-${qi}`)}</p>
              ));
        nodes.push(<blockquote key={`blk-${curKey}`}>{bodyContent}</blockquote>);
      }
      continue;
    }

    // 8. Unordered or Ordered List
    if (LIST_LINE_RE.test(line)) {
      const items: ParsedListItem[] = [];
      while (i < lines.length) {
        const m = LIST_LINE_RE.exec(lines[i]);
        if (!m) break;
        const ordered = /^\d+\.$/.test(m[2]);
        let itemText = m[3];
        let checked: boolean | undefined;
        if (!ordered) {
          const taskMatch = TASK_ITEM_RE.exec(itemText);
          if (taskMatch) {
            checked = taskMatch[1].toLowerCase() === 'x';
            itemText = taskMatch[2];
          }
        }
        items.push({
          indent: m[1].replace(/\t/g, '  ').length,
          ordered,
          text: itemText,
          ...(checked !== undefined ? { checked } : {}),
        });
        i++;
      }
      nodes.push(...renderListItems(items, `lst-${blockKey++}`));
      continue;
    }

    // 9. Markdown table
    if (isTableStart(lines, i)) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const colCount = Math.max(headers.length, ...rows.map((r) => r.length));
      const colIndexes = Array.from({ length: colCount }, (_, ci) => ci);
      const curKey = blockKey++;
      nodes.push(
        <div key={`blk-${curKey}`} className="md-table-scroll">
          <table className="md-table">
            <thead>
              <tr>
                {colIndexes.map((hi) => (
                  <th key={hi}>{renderInline(headers[hi] ?? '', `th-${curKey}-${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {colIndexes.map((ci) => (
                    <td key={ci}>{renderInline(r[ci] ?? '', `td-${curKey}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 10. Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length > 0) {
      const curKey = blockKey++;
      nodes.push(
        <p key={`blk-${curKey}`}>
          {paraLines.map((pl, pi) => (
            <React.Fragment key={pi}>
              {pi > 0 && <br />}
              {renderInline(pl, `p-${curKey}-${pi}`)}
            </React.Fragment>
          ))}
        </p>,
      );
    }

    if (i <= prevI) {
      i = prevI + 1;
    }
  }

  return nodes;
}

const MarkdownBlock = React.memo<{
  text: string;
  blockIndex: number;
  headingIdPrefix?: string;
}>(({ text, blockIndex, headingIdPrefix }) => {
  const ctx = useContext(MarkdownRenderContext);
  return <>{renderMarkdownNodes(text, { ctx, blockIndex, idPrefix: headingIdPrefix })}</>;
});

const MarkdownInner: React.FC<MarkdownProps> = ({
  text,
  streaming = false,
  onGenUiAction,
  onPreviewImage,
  workspacePath,
  driveDir,
  stateScopeKey,
  headingIdPrefix,
}) => {
  const parentCtx = useContext(MarkdownRenderContext);
  const hasExplicitOverrides = Boolean(
    onGenUiAction || onPreviewImage || workspacePath || driveDir || stateScopeKey,
  );

  const mergedCtx = useMemo<MarkdownContextValue>(
    () => ({
      onGenUiAction: onGenUiAction ?? parentCtx.onGenUiAction,
      onPreviewImage: onPreviewImage ?? parentCtx.onPreviewImage,
      workspacePath: workspacePath ?? parentCtx.workspacePath,
      driveDir: driveDir ?? parentCtx.driveDir,
      stateScopeKey: stateScopeKey ?? parentCtx.stateScopeKey,
    }),
    [
      onGenUiAction,
      onPreviewImage,
      workspacePath,
      driveDir,
      stateScopeKey,
      parentCtx.onGenUiAction,
      parentCtx.onPreviewImage,
      parentCtx.workspacePath,
      parentCtx.driveDir,
      parentCtx.stateScopeKey,
    ],
  );

  const blocks = useMemo(() => (text ? splitStableMarkdownBlocks(text) : []), [text]);

  if (!text || blocks.length === 0) return null;

  const content = (
    <div className="md-body">
      {blocks.map((block, idx) => (
        <MarkdownBlock
          key={idx}
          text={block}
          blockIndex={idx}
          headingIdPrefix={headingIdPrefix}
        />
      ))}
    </div>
  );

  // Keep streaming prop accepted for caller contract compatibility
  void streaming;

  if (hasExplicitOverrides) {
    return (
      <MarkdownRenderContext.Provider value={mergedCtx}>
        {content}
      </MarkdownRenderContext.Provider>
    );
  }

  return content;
};

export const Markdown = React.memo(MarkdownInner);
