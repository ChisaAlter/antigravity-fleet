import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Mermaid } from 'mermaid';
import {
  DotMatrix3x3,
  IconAlertCircle,
  IconCheck,
  IconClose,
  IconCode,
  IconCopy,
  IconExpand,
  IconRefresh,
} from '../Icons';

let mermaidModulePromise: Promise<Mermaid> | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidGlobalSeq = 0;

function loadMermaid(): Promise<Mermaid> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then((mod) => mod.default);
  }
  return mermaidModulePromise;
}

function enqueueMermaidTask<T>(task: (m: Mermaid) => Promise<T>): Promise<T> {
  const run = mermaidRenderQueue.then(async () => {
    const mermaid = await loadMermaid();
    return task(mermaid);
  });
  mermaidRenderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function readDocumentIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return el.getAttribute('data-theme') === 'dark' || el.classList.contains('dark');
}

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState<boolean>(() => readDocumentIsDark());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setIsDark(readDocumentIsDark());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  return isDark;
}

function copyTextSafe(text: string): Promise<boolean> {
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

function downloadSvgFile(svgMarkup: string, filename = 'diagram.svg'): void {
  if (typeof document === 'undefined' || !svgMarkup) return;
  const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseSvgIntrinsicSize(svgMarkup: string): { width: number; height: number } | null {
  if (!svgMarkup) return null;
  const vbMatch = /\bviewBox=["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(
    svgMarkup,
  );
  if (vbMatch) {
    const w = Number(vbMatch[3]);
    const h = Number(vbMatch[4]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
  }
  const wMatch = /\bwidth=["']([\d.]+)(?:px)?["']/i.exec(svgMarkup);
  const hMatch = /\bheight=["']([\d.]+)(?:px)?["']/i.exec(svgMarkup);
  if (wMatch && hMatch) {
    const w = Number(wMatch[1]);
    const h = Number(hMatch[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
  }
  return null;
}

export interface MermaidBlockProps {
  code: string;
  isClosed?: boolean;
}

const MermaidBlock: React.FC<MermaidBlockProps> = ({ code, isClosed = true }) => {
  const isDark = useDocumentDarkMode();
  const rawUid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [svgMarkup, setSvgMarkup] = useState<string>('');
  const [status, setStatus] = useState<'streaming' | 'loading' | 'ready' | 'error'>(
    isClosed ? 'loading' : 'streaming',
  );
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [modalZoom, setModalZoom] = useState(1.1);
  const [copiedKind, setCopiedKind] = useState<'svg' | 'source' | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);

  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const trimmedCode = useMemo(() => code.trim(), [code]);

  useEffect(() => {
    if (!isClosed) {
      setStatus('streaming');
      setErrorMessage('');
      return;
    }
    if (!trimmedCode) {
      setStatus('error');
      setErrorMessage('Mermaid 图表源码为空');
      setSvgMarkup('');
      return;
    }

    let cancelled = false;
    setStatus('loading');
    setErrorMessage('');

    const svgId = `capy-mmd-${rawUid}-${++mermaidGlobalSeq}`;

    void enqueueMermaidTask(async (mermaid) => {
      try {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDark ? 'dark' : 'default',
          fontFamily:
            '"Inter", "Segoe UI", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif',
        });
        await mermaid.parse(trimmedCode);
        const result = await mermaid.render(svgId, trimmedCode);
        return result.svg;
      } finally {
        if (typeof document !== 'undefined') {
          document.getElementById(svgId)?.remove();
          document.getElementById(`d${svgId}`)?.remove();
        }
      }
    })
      .then((svg) => {
        if (cancelled) return;
        setSvgMarkup(svg);
        setStatus('ready');
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err || 'Mermaid 语法解析失败');
        setErrorMessage(msg);
        setStatus('error');
      });

    return () => {
      cancelled = true;
    };
  }, [trimmedCode, isClosed, isDark, rawUid, retrySeq]);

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

  const markCopied = useCallback((kind: 'svg' | 'source') => {
    setCopiedKind(kind);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKind(null);
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  const handleCopySvg = useCallback(() => {
    if (!svgMarkup) return;
    void copyTextSafe(svgMarkup).then((ok) => {
      if (ok) markCopied('svg');
    });
  }, [svgMarkup, markCopied]);

  const handleCopySource = useCallback(() => {
    void copyTextSafe(code).then((ok) => {
      if (ok) markCopied('source');
    });
  }, [code, markCopied]);

  const intrinsicSize = useMemo(() => parseSvgIntrinsicSize(svgMarkup), [svgMarkup]);

  if (status === 'streaming') {
    return (
      <div className="genui-root">
        <div className="genui-card capy-mermaid-card">
          <div className="genui-card-toolbar">
            <div className="genui-card-title-group">
              <span className="genui-card-badge">Mermaid</span>
              <span className="genui-card-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <DotMatrix3x3 small />
                <span>正在流式接收图表定义…</span>
              </span>
            </div>
            <div className="genui-card-actions">
              <button
                type="button"
                className="genui-action-btn"
                onClick={handleCopySource}
                title="复制源码"
              >
                {copiedKind === 'source' ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copiedKind === 'source' ? '已复制' : '源码'}</span>
              </button>
            </div>
          </div>
          {trimmedCode && (
            <pre className="genui-raw-pre capy-mermaid-streaming-pre">
              <code>{trimmedCode}</code>
            </pre>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="genui-root">
      <div className={`genui-card capy-mermaid-card ${status === 'error' ? 'genui-fallback-card' : ''}`}>
        <div className="genui-card-toolbar">
          <div className="genui-card-title-group">
            <span className="genui-card-badge">Mermaid</span>
            {status === 'loading' && (
              <span className="genui-card-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <DotMatrix3x3 small />
                <span>正在渲染图表…</span>
              </span>
            )}
            {status === 'error' && (
              <span className="genui-card-sub" style={{ color: 'var(--danger)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <IconAlertCircle size={12} />
                <span>图表语法回退显示</span>
              </span>
            )}
          </div>

          <div className="genui-card-actions">
            {status === 'ready' && !showSource && (
              <div className="capy-mermaid-zoom-group" role="group" aria-label="缩放图表">
                <button
                  type="button"
                  className="genui-action-btn"
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.2).toFixed(2))))}
                  title="缩小"
                  aria-label="缩小图表"
                >
                  −
                </button>
                <button
                  type="button"
                  className="genui-action-btn"
                  onClick={() => setZoom(1)}
                  title="重置为 100%"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="genui-action-btn"
                  onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.2).toFixed(2))))}
                  title="放大"
                  aria-label="放大图表"
                >
                  +
                </button>
              </div>
            )}

            {status === 'ready' && svgMarkup && (
              <button
                type="button"
                className={`genui-action-btn ${copiedKind === 'svg' ? 'active' : ''}`}
                onClick={handleCopySvg}
                title="复制渲染后的 SVG 代码"
              >
                {copiedKind === 'svg' ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copiedKind === 'svg' ? '已复制 SVG' : '复制 SVG'}</span>
              </button>
            )}

            <button
              type="button"
              className={`genui-action-btn ${copiedKind === 'source' ? 'active' : ''}`}
              onClick={handleCopySource}
              title="复制 Mermaid 源码"
            >
              {copiedKind === 'source' ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span>{copiedKind === 'source' ? '已复制源码' : '复制源码'}</span>
            </button>

            {status === 'error' && (
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => setRetrySeq((n) => n + 1)}
                title="重试渲染"
              >
                <IconRefresh size={12} />
                <span>重试</span>
              </button>
            )}

            <button
              type="button"
              className={`genui-action-btn ${showSource ? 'active' : ''}`}
              onClick={() => setShowSource((v) => !v)}
              title={showSource ? '切换回图表视图' : '查看 Mermaid 源码'}
            >
              <IconCode size={12} />
              <span>{showSource ? '图表' : '源码'}</span>
            </button>

            {status === 'ready' && svgMarkup && (
              <button
                type="button"
                className="genui-action-btn"
                onClick={() => {
                  setModalZoom(1.1);
                  setFullscreen(true);
                }}
                title="全屏放大查看"
                aria-label="全屏放大查看"
              >
                <IconExpand size={12} />
              </button>
            )}
          </div>
        </div>

        {status === 'error' ? (
          <div className="capy-mermaid-error-wrap">
            {errorMessage && <div className="genui-fallback-error">{errorMessage}</div>}
            <pre className="genui-raw-pre">
              <code>{code}</code>
            </pre>
          </div>
        ) : showSource ? (
          <pre className="genui-raw-pre">
            <code>{code}</code>
          </pre>
        ) : status === 'loading' ? (
          <div className="genui-skeleton" style={{ padding: '8px 2px' }}>
            <div className="genui-skeleton-bars">
              <span className="genui-skeleton-bar" style={{ width: '68%' }} />
              <span className="genui-skeleton-bar" style={{ width: '44%' }} />
            </div>
          </div>
        ) : (
          <div className="capy-mermaid-viewport">
            <div
              className="capy-mermaid-stage"
              style={
                zoom !== 1 && intrinsicSize
                  ? {
                      width: Math.max(120, Math.round(intrinsicSize.width * zoom)),
                      height: Math.max(80, Math.round(intrinsicSize.height * zoom)),
                    }
                  : undefined
              }
            >
              <div
                className={`capy-mermaid-svg-wrap ${zoom === 1 ? 'is-fit' : 'is-zoomed'}`}
                style={
                  zoom !== 1
                    ? {
                        transform: `scale(${zoom})`,
                        transformOrigin: 'top left',
                      }
                    : undefined
                }
                dangerouslySetInnerHTML={{ __html: svgMarkup }}
              />
            </div>
          </div>
        )}
      </div>

      {fullscreen &&
        svgMarkup &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="capy-genui-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="Mermaid 全屏图表预览"
            onClick={() => setFullscreen(false)}
          >
            <div className="capy-genui-modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="capy-genui-modal-head">
                <div className="genui-card-title-group">
                  <span className="genui-card-badge">Mermaid</span>
                  <span className="genui-card-title">全屏图表查看</span>
                </div>
                <div className="genui-card-actions">
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setModalZoom((z) => Math.max(0.4, Number((z - 0.25).toFixed(2))))}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setModalZoom(1)}
                  >
                    {Math.round(modalZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setModalZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className={`genui-action-btn ${copiedKind === 'svg' ? 'active' : ''}`}
                    onClick={handleCopySvg}
                  >
                    {copiedKind === 'svg' ? <IconCheck size={12} /> : <IconCopy size={12} />}
                    <span>{copiedKind === 'svg' ? '已复制 SVG' : '复制 SVG'}</span>
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => downloadSvgFile(svgMarkup, 'mermaid-diagram.svg')}
                  >
                    <span>下载 SVG</span>
                  </button>
                  <button
                    type="button"
                    className="genui-action-btn"
                    onClick={() => setFullscreen(false)}
                    aria-label="关闭全屏预览"
                  >
                    <IconClose size={13} />
                    <span>关闭</span>
                  </button>
                </div>
              </div>
              <div className="capy-genui-modal-body capy-mermaid-modal-body">
                <div
                  className="capy-mermaid-stage"
                  style={
                    intrinsicSize
                      ? {
                          width: Math.max(160, Math.round(intrinsicSize.width * modalZoom)),
                          height: Math.max(100, Math.round(intrinsicSize.height * modalZoom)),
                        }
                      : undefined
                  }
                >
                  <div
                    className="capy-mermaid-svg-wrap is-zoomed"
                    style={{
                      transform: `scale(${modalZoom})`,
                      transformOrigin: 'top left',
                    }}
                    dangerouslySetInnerHTML={{ __html: svgMarkup }}
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
};

export default React.memo(MermaidBlock);
