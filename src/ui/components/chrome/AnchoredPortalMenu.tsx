import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { registerEscapeHandler } from './overlayEscapeStack';

export interface AnchoredPortalMenuProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  align?: 'left' | 'right';
  className?: string;
  role?: 'menu' | 'dialog' | 'listbox';
  ariaLabel?: string;
  zIndex?: number | string;
  onClose: () => void;
  children: React.ReactNode;
}

export const AnchoredPortalMenu: React.FC<AnchoredPortalMenuProps> = ({
  open,
  anchorRef,
  align = 'right',
  className = 'popover-menu capy-header-menu',
  role = 'menu',
  ariaLabel,
  zIndex = 'var(--z-popover)',
  onClose,
  children,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !menuRef.current) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const rect = anchor.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pad = 8;

      let left = align === 'left' ? rect.left : rect.right - menuRect.width;
      if (left + menuRect.width > vw - pad) {
        left = vw - menuRect.width - pad;
      }
      if (left < pad) left = pad;

      let top = rect.bottom + 4;
      if (top + menuRect.height > vh - pad) {
        const flipped = rect.top - menuRect.height - 4;
        top = flipped >= pad ? flipped : Math.max(pad, vh - menuRect.height - pad);
      }
      setPos({ left, top, ready: true });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open, anchorRef, align, children]);

  useEffect(() => {
    if (!open) {
      setPos((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      const items = menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
      );
      const checked = menuRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]:not(:disabled)',
      );
      (checked ?? items?.[0])?.focus();
    });
    const handlePointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.key === 'ArrowDown' ||
        ev.key === 'ArrowUp' ||
        ev.key === 'Home' ||
        ev.key === 'End'
      ) {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLElement>(
            '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
          ) ?? [],
        );
        if (items.length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        const idx = items.indexOf(document.activeElement as HTMLElement);
        let nextIdx = 0;
        if (ev.key === 'ArrowDown') {
          nextIdx = idx < 0 ? 0 : (idx + 1) % items.length;
        } else if (ev.key === 'ArrowUp') {
          nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
        } else if (ev.key === 'End') {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus();
      }
    };
    const unregisterEscape = registerEscapeHandler(() => {
      onClose();
      const anchorEl = anchorRef.current;
      const focusTarget =
        anchorEl && anchorEl instanceof HTMLButtonElement
          ? anchorEl
          : anchorEl?.querySelector<HTMLElement>('button:not(:disabled), [tabindex="0"]');
      focusTarget?.focus();
      return true;
    });
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      unregisterEscape();
      window.cancelAnimationFrame(raf);
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, anchorRef, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={menuRef}
      className={className}
      role={role}
      aria-label={ariaLabel}
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        right: 'auto',
        bottom: 'auto',
        zIndex,
        marginTop: 0,
        opacity: pos.ready ? 1 : 0,
      }}
    >
      {children}
    </div>,
    document.body,
  );
};

export interface OverflowFadeTextProps extends React.HTMLAttributes<HTMLElement> {
  as?: 'span' | 'div';
}

export const OverflowFadeText: React.FC<OverflowFadeTextProps> = ({
  as = 'span',
  className = '',
  style,
  children,
  ...rest
}) => {
  const ref = useRef<HTMLElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let disposed = false;
    const measure = () => {
      if (disposed) return;
      const next = el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1;
      setOverflowing((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof document !== 'undefined') {
      void document.fonts?.ready.then(measure);
    }
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        disposed = true;
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.parentElement) observer.observe(el.parentElement);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [children]);

  const Tag = as;
  const resolvedClass = overflowing ? `${className} mask-fade-r`.trim() : className;
  const resolvedStyle: React.CSSProperties = {
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    ...(overflowing ? undefined : { WebkitMaskImage: 'none', maskImage: 'none' }),
    ...style,
  };

  return (
    <Tag
      ref={ref as React.RefObject<never>}
      {...rest}
      data-overflow={overflowing ? 'true' : 'false'}
      className={resolvedClass}
      style={resolvedStyle}
    >
      {children}
    </Tag>
  );
};
