import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { bridge } from '../bridge';
import { IconClose, IconCopy, IconExpand, IconFolder, IconPlus } from './Icons';
import { emitCaptainToast } from './Toast';
import { OverflowFadeText } from './chrome/AnchoredPortalMenu';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';
import { copyTextSafe } from '../utils/dom';

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  localPath?: string;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 6;

function clampScale(next: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(next.toFixed(3))));
}

function extractLocalPath(src: string, explicitLocalPath?: string, alt?: string): string | null {
  if (explicitLocalPath?.trim()) {
    return explicitLocalPath.trim();
  }
  const trimmed = src.trim();
  if (/^file:\/\//i.test(trimmed)) {
    const raw = trimmed.replace(/^file:\/\//i, '').split('#')[0];
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // keep raw path when percent encoding is incomplete
    }
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1).replace(/\//g, '\\') : decoded;
  }
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/api/')) {
    return trimmed;
  }
  const cleanAlt = alt?.trim() ?? '';
  if (/^[A-Za-z]:[\\/]|^\\\\|^\//.test(cleanAlt)) {
    return cleanAlt;
  }
  return null;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  src,
  alt,
  localPath,
  onClose,
}) => {
  const [fitMode, setFitMode] = useState(true);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [showingFolder, setShowingFolder] = useState(false);

  const dragOriginRef = useRef<{ x: number; y: number; startX: number; startY: number } | null>(
    null,
  );
  const overlayRef = useRef<HTMLDivElement>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    const raf = window.requestAnimationFrame(() => {
      overlayRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      const prev = prevFocusedRef.current;
      prevFocusedRef.current = null;
      if (prev && prev.isConnected) {
        try {
          prev.focus();
        } catch {
          // ignore focus restoration errors
        }
      }
    };
  }, []);

  useEffect(() => {
    setFitMode(true);
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setNaturalSize(null);
  }, [src]);

  const resolvedLocalPath = useMemo(
    () => extractLocalPath(src, localPath, alt),
    [src, localPath, alt],
  );

  const copyTarget = useMemo(() => {
    if (resolvedLocalPath) return resolvedLocalPath;
    if (/^https?:\/\//i.test(src.trim())) return src.trim();
    if (alt?.trim()) return alt.trim();
    return null;
  }, [resolvedLocalPath, src, alt]);

  const zoomIn = useCallback(() => {
    setFitMode(false);
    setScale((cur) => clampScale((fitMode ? 1 : cur) * 1.25));
  }, [fitMode]);

  const zoomOut = useCallback(() => {
    setFitMode(false);
    setScale((cur) => clampScale((fitMode ? 1 : cur) / 1.25));
  }, [fitMode]);

  const resetOneToOne = useCallback(() => {
    setFitMode(false);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const resetFit = useCallback(() => {
    setFitMode(true);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const unregisterEscape = registerEscapeHandler(() => {
      onClose();
      return true;
    }, 40);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomIn();
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomOut();
      } else if (e.key === '0') {
        e.preventDefault();
        resetOneToOne();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        resetFit();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      unregisterEscape();
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose, zoomIn, zoomOut, resetOneToOne, resetFit]);

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setFitMode(false);
    setScale((cur) => clampScale((fitMode ? 1 : cur) * factor));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (fitMode && scale <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    dragOriginRef.current = {
      x: e.clientX,
      y: e.clientY,
      startX: offset.x,
      startY: offset.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !dragOriginRef.current) return;
    const dx = e.clientX - dragOriginRef.current.x;
    const dy = e.clientY - dragOriginRef.current.y;
    setOffset({
      x: dragOriginRef.current.startX + dx,
      y: dragOriginRef.current.startY + dy,
    });
  };

  const handlePointerUp = () => {
    setDragging(false);
    dragOriginRef.current = null;
  };

  const handleCopyPath = async () => {
    if (!copyTarget) return;
    const ok = await copyTextSafe(copyTarget);
    if (ok) {
      emitCaptainToast(
        resolvedLocalPath ? `已复制路径：${resolvedLocalPath}` : '已复制到剪贴板',
        'success',
      );
    } else {
      emitCaptainToast('复制失败，请手动选择复制', 'error');
    }
  };

  const handleShowInFolder = async () => {
    if (!resolvedLocalPath || showingFolder) return;
    setShowingFolder(true);
    try {
      const opened = await bridge.showInFolder(resolvedLocalPath);
      if (!opened) {
        emitCaptainToast('无法在系统文件管理器中定位该文件', 'warning');
      }
    } finally {
      setShowingFolder(false);
    }
  };

  const displayTitle =
    alt?.trim() ||
    resolvedLocalPath?.split(/[\\/]/).filter(Boolean).pop() ||
    '图片预览';

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={overlayRef}
      tabIndex={-1}
      data-overlay-layer="lightbox"
      className="lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      onClick={onClose}
    >
      <div className="lightbox-toolbar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-meta">
          <OverflowFadeText className="lightbox-title" title={resolvedLocalPath || alt || src}>
            {displayTitle}
          </OverflowFadeText>
          {naturalSize && (
            <span className="lightbox-dim">
              {naturalSize.w} × {naturalSize.h}
            </span>
          )}
        </div>

        <div className="lightbox-controls">
          <button
            type="button"
            className="lightbox-btn"
            title="缩小 (-)"
            aria-label="缩小"
            onClick={zoomOut}
          >
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M5 12H19" />
            </svg>
          </button>
          <span className="lightbox-zoom-readout">
            {fitMode ? '适应' : `${Math.round(scale * 100)}%`}
          </span>
          <button
            type="button"
            className="lightbox-btn"
            title="放大 (+)"
            aria-label="放大"
            onClick={zoomIn}
          >
            <IconPlus size={13} />
          </button>
          <button
            type="button"
            className={`lightbox-btn ${!fitMode && Math.abs(scale - 1) < 0.01 ? 'active' : ''}`}
            title="原始尺寸 1:1 (0)"
            onClick={resetOneToOne}
          >
            1:1
          </button>
          <button
            type="button"
            className={`lightbox-btn ${fitMode ? 'active' : ''}`}
            title="适应窗口 (F)"
            onClick={resetFit}
          >
            <IconExpand size={12.5} />
            <span>适应</span>
          </button>

          {copyTarget && (
            <button
              type="button"
              className="lightbox-btn"
              title={resolvedLocalPath ? `复制路径：${resolvedLocalPath}` : '复制图片链接/名称'}
              onClick={() => void handleCopyPath()}
            >
              <IconCopy size={12.5} />
              <span>{resolvedLocalPath ? '复制路径' : '复制'}</span>
            </button>
          )}

          {resolvedLocalPath && (
            <button
              type="button"
              className="lightbox-btn"
              disabled={showingFolder}
              title={`在系统文件夹中展示：${resolvedLocalPath}`}
              onClick={() => void handleShowInFolder()}
            >
              <IconFolder size={12.5} />
              <span>{showingFolder ? '打开中…' : '在文件夹中展示'}</span>
            </button>
          )}

          <button
            type="button"
            className="lightbox-btn is-close"
            title="关闭 (Esc)"
            aria-label="关闭图片预览"
            onClick={onClose}
          >
            <IconClose size={13} />
            <span>关闭</span>
          </button>
        </div>
      </div>

      <div
        className={`lightbox-stage ${!fitMode || scale > 1 ? 'is-pannable' : ''} ${dragging ? 'is-dragging' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <img
          src={src}
          alt={displayTitle}
          draggable={false}
          className={`lightbox-img ${fitMode ? 'is-fit' : 'is-zoomed'}`}
          style={
            fitMode
              ? undefined
              : {
                  transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                }
          }
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (fitMode) {
              resetOneToOne();
            } else {
              resetFit();
            }
          }}
        />
      </div>
    </div>,
    document.body,
  );
};
