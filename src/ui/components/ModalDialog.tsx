import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';

export interface ModalDialogProps {
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  backdropClassName?: string;
  cardClassName?: string;
  cardStyle?: React.CSSProperties;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  children: React.ReactNode;
}

/**
 * Shared accessible modal shell with:
 * - document.body portal under canonical `--z-modal` layer
 * - capture-phase Escape handling (never leaks to underlying transcript/inbox)
 * - same-origin backdrop close (pointerdown AND click must both happen on backdrop)
 * - bare-Enter guard inside non-button/non-textarea inputs so IME confirm / path edit never premature-submits
 */
export const ModalDialog: React.FC<ModalDialogProps> = ({
  open,
  busy = false,
  onClose,
  backdropClassName,
  cardClassName,
  cardStyle,
  ariaLabel,
  ariaLabelledBy,
  children,
}) => {
  const pointerDownOnBackdropRef = useRef(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Capture trigger element synchronously on open transition BEFORE child autoFocus mutates activeElement.
  if (open && !wasOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    if (active instanceof HTMLElement && !cardRef.current?.contains(active)) {
      previousFocusRef.current = active;
    } else if (!previousFocusRef.current) {
      previousFocusRef.current = null;
    }
  }

  const restorePreviousFocus = () => {
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && prev.isConnected) {
      window.requestAnimationFrame(() => prev.focus());
    }
  };

  useEffect(() => {
    if (open && !wasOpenRef.current && typeof document !== 'undefined') {
      const raf = window.requestAnimationFrame(() => {
        if (document.querySelector('[data-overlay-layer="lightbox"]')) return;
        const card = cardRef.current;
        if (!card || card.contains(document.activeElement)) return;
        const firstFocusable = card.querySelector<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (firstFocusable ?? card).focus();
      });
      wasOpenRef.current = true;
      return () => window.cancelAnimationFrame(raf);
    } else if (!open && wasOpenRef.current) {
      restorePreviousFocus();
    }
    wasOpenRef.current = open;
    return undefined;
  }, [open]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        restorePreviousFocus();
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    return registerEscapeHandler(() => {
      if (!busyRef.current) {
        onCloseRef.current();
      }
      return true;
    }, 20);
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={backdropClassName ? `modal-backdrop ${backdropClassName}` : 'modal-backdrop'}
      onMouseDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (!busy && startedOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className={cardClassName ? `modal-card ${cardClassName}` : 'modal-card'}
        style={cardStyle}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        onMouseDown={() => {
          pointerDownOnBackdropRef.current = false;
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            const card = cardRef.current;
            if (!card) return;
            const focusables = Array.from(
              card.querySelectorAll<HTMLElement>(
                'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
              ),
            ).filter((el) => el.offsetParent !== null || el === document.activeElement);
            if (focusables.length === 0) {
              e.preventDefault();
              card.focus();
              return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (e.shiftKey) {
              if (active === first || active === card || !card.contains(active)) {
                e.preventDefault();
                last.focus();
              }
            } else {
              if (active === last || !card.contains(active)) {
                e.preventDefault();
                first.focus();
              }
            }
            return;
          }
          if (
            e.key === 'Enter' &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.shiftKey &&
            !e.altKey &&
            !e.nativeEvent.isComposing &&
            e.target instanceof HTMLInputElement &&
            e.target.type !== 'submit' &&
            e.target.type !== 'button' &&
            !e.target.dataset.allowBareEnter
          ) {
            e.preventDefault();
          }
        }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
};
